<?php

declare(strict_types=1);

namespace Indexr\Otel\Core;

use Throwable;

/**
 * Browser telemetry for any PHP application, with no framework adapter: serves the snippet at
 * `/{path}/script` and relays its batches posted to `/{path}`.
 *
 * Call it first in the front controller (`public/index.php`), or from one controller action:
 *
 *     if (Indexr\Otel\Core\BrowserEndpoint::fromEnvironment()?->serve()) {
 *         return;
 *     }
 *
 * It applies the same rules as the Laravel adapter: only same-origin requests that carry the session
 * cookie are relayed, every field is checked by {@see BrowserTelemetry}, and the relay always answers
 * 204 so a caller learns nothing about why a batch was dropped. It does not rate-limit; put a limit on
 * the relay path in the web server or proxy.
 */
final class BrowserEndpoint
{
    private const PATH = '#^[A-Za-z0-9_\-/]{1,100}$#';
    private const COOKIE = '/^[A-Za-z0-9_.\-]{1,100}$/';

    public function __construct(
        private readonly string $path = '_indexer/browser',
        private readonly float $sampleRate = 0.1,
        private readonly ?string $frontendProjectId = null,
        private readonly ?string $frontendRevisionId = null,
        private readonly string $sessionCookie = 'PHPSESSID',
        private readonly ?string $projectRoot = null,
        private readonly bool $devTrust = false,
    ) {
    }

    /**
     * The endpoint configured by `INDEXER_OTEL_BROWSER*` variables (the same names the Laravel adapter reads),
     * or null when browser telemetry is off or its path or cookie name is not valid.
     *
     * @param array<string, string|false|null>|null $environment Read instead of the process environment (for tests).
     */
    public static function fromEnvironment(?array $environment = null): ?self
    {
        $read = self::reader($environment);
        if (!in_array(strtolower((string) $read('INDEXER_OTEL_BROWSER')), ['1', 'true', 'yes', 'on'], true)) {
            return null;
        }
        $path = trim($read('INDEXER_OTEL_BROWSER_PATH') ?? '_indexer/browser', '/');
        $cookie = $read('INDEXER_OTEL_BROWSER_SESSION_COOKIE') ?? (session_name() ?: 'PHPSESSID');
        if (preg_match(self::PATH, $path) !== 1 || str_contains($path, '..') || preg_match(self::COOKIE, $cookie) !== 1) {
            return null;
        }
        $rate = $read('INDEXER_OTEL_BROWSER_SAMPLE_RATE');
        return new self(
            $path,
            is_numeric($rate) ? (float) $rate : 0.1,
            $read('INDEXER_OTEL_BROWSER_PROJECT_ID'),
            $read('INDEXER_OTEL_BROWSER_REVISION_ID'),
            $cookie,
            $read('INDEXER_OTEL_PROJECT_ROOT'),
            self::devTrust($read)
        );
    }

    /**
     * @param array<string, string|false|null>|null $environment
     * @return callable(string): ?string
     */
    private static function reader(?array $environment): callable
    {
        return static function (string $name) use ($environment): ?string {
            $value = $environment !== null ? ($environment[$name] ?? null) : ($_SERVER[$name] ?? $_ENV[$name] ?? getenv($name));
            return is_string($value) && $value !== '' ? $value : null;
        };
    }

    /**
     * Whether a request made by a page of this application, for adapters that name the screen view a request
     * belongs to (`ServerRequestSpan::tagBrowserView`). It applies the relay's rule: the browser marks the request
     * same-origin and it carries the session cookie (or, in local development only, `INDEXER_OTEL_BROWSER_DEV_TRUST`).
     * False when browser telemetry is off.
     *
     * @param array<string, mixed> $cookies
     * @param array<string, string|false|null>|null $environment Read instead of the process environment (for tests).
     */
    public static function isFromOwnPage(mixed $secFetchSite, array $cookies, ?array $environment = null): bool
    {
        $read = self::reader($environment);
        if (!in_array(strtolower((string) $read('INDEXER_OTEL_BROWSER')), ['1', 'true', 'yes', 'on'], true)) {
            return false;
        }
        $cookie = $read('INDEXER_OTEL_BROWSER_SESSION_COOKIE') ?? (session_name() ?: 'PHPSESSID');
        return BrowserTelemetry::trustsRequest(
            $secFetchSite,
            preg_match(self::COOKIE, $cookie) === 1 && isset($cookies[$cookie]) && $cookies[$cookie] !== '',
            self::devTrust($read),
        );
    }

    /**
     * Whether `INDEXER_OTEL_BROWSER_DEV_TRUST` is on in a development environment, for adapters that apply the
     * relay's trust rule with their own cookie handling (the Laravel adapter).
     *
     * @param array<string, string|false|null>|null $environment Read instead of the process environment (for tests).
     */
    public static function devTrustEnabled(?array $environment = null): bool
    {
        return self::devTrust(self::reader($environment));
    }

    /**
     * Whether the environment (`APP_ENV`, `APP_ENVIRONMENT` or `SYMFONY_ENV`) is named as a development one.
     *
     * @param array<string, string|false|null>|null $environment Read instead of the process environment (for tests).
     */
    public static function isDevelopment(?array $environment = null): bool
    {
        return self::namesDevelopment(self::reader($environment));
    }

    /** @param callable(string): ?string $read */
    private static function namesDevelopment(callable $read): bool
    {
        $environment = strtolower((string) ($read('APP_ENV') ?? $read('APP_ENVIRONMENT') ?? $read('SYMFONY_ENV')));
        return in_array($environment, self::DEV_ENVIRONMENTS, true);
    }

    private const DEV_ENVIRONMENTS = ['local', 'dev', 'development', 'test', 'testing'];
    private static bool $warned = false;

    /**
     * `INDEXER_OTEL_BROWSER_DEV_TRUST` lets same-origin views without the session cookie through, for a local dev
     * server whose proxy does not carry it. It applies only when the environment (`APP_ENV`, `APP_ENVIRONMENT`
     * or `SYMFONY_ENV`) is named as a development one; in any other case, production included, it is ignored and
     * one warning is logged.
     *
     * @param callable(string): ?string $read
     */
    private static function devTrust(callable $read): bool
    {
        if (!in_array(strtolower((string) $read('INDEXER_OTEL_BROWSER_DEV_TRUST')), ['1', 'true', 'yes', 'on'], true)) {
            return false;
        }
        if (self::namesDevelopment($read)) {
            return true;
        }
        if (!self::$warned) {
            self::$warned = true;
            error_log('developer-assistant-otel: INDEXER_OTEL_BROWSER_DEV_TRUST is ignored outside a development environment.');
        }
        return false;
    }

    /**
     * The response for a browser telemetry request, or null when the request is not one and belongs to the application.
     *
     * @param array<string, string|list<string>> $headers Request headers; names in any case.
     * @param array<string, mixed> $cookies
     * @param array<string, string|false|null>|null $environment Read instead of the process environment (for tests).
     * @param (callable(string, string): bool)|null $send Transport override for tests.
     * @return array{status: int, headers: array<string, string>, body: string}|null
     */
    public function handle(
        string $method,
        string $uri,
        array $headers,
        array $cookies,
        string $body,
        ?array $environment = null,
        ?callable $send = null
    ): ?array {
        $requestPath = trim((string) parse_url($uri, PHP_URL_PATH), '/');
        $method = strtoupper($method);
        if ($method === 'GET' && $requestPath === $this->path . '/script') {
            return ['status' => 200, 'headers' => [
                'Content-Type' => 'application/javascript; charset=utf-8',
                'Cache-Control' => 'public, max-age=300',
                'X-Content-Type-Options' => 'nosniff',
            ], 'body' => BrowserTelemetry::script($this->path, $this->sampleRate, $this->frontendProjectId, $this->frontendRevisionId)];
        }
        if ($method !== 'POST' || $requestPath !== $this->path) {
            return null;
        }
        try {
            $headers = array_change_key_case($headers, CASE_LOWER);
            $fromOwnPage = BrowserTelemetry::trustsRequest(
                is_array($headers['sec-fetch-site'] ?? null) ? ($headers['sec-fetch-site'][0] ?? null) : ($headers['sec-fetch-site'] ?? null),
                isset($cookies[$this->sessionCookie]) && $cookies[$this->sessionCookie] !== '',
                $this->devTrust,
            );
            if ($fromOwnPage) {
                $resource = (new ResourceDetector($this->projectRoot))->detect($environment ?? []);
                $collector = BrowserTelemetry::endpoint($environment === null ? null : array_filter($environment, 'is_string'));
                BrowserTelemetry::relay($body, $resource, $collector, $send);
            }
        } catch (Throwable) {
            // Telemetry must never fail a request.
        }
        return ['status' => 204, 'headers' => [], 'body' => ''];
    }

    /**
     * Answers the current request from PHP's globals when it is a browser telemetry request. Returns true when it
     * sent the response, so the caller stops; false when the request belongs to the application.
     */
    public function serve(): bool
    {
        $headers = [];
        foreach ($_SERVER as $name => $value) {
            if (is_string($name) && str_starts_with($name, 'HTTP_') && is_string($value)) {
                $headers[str_replace('_', '-', strtolower(substr($name, 5)))] = $value;
            }
        }
        $method = (string) ($_SERVER['REQUEST_METHOD'] ?? 'GET');
        $uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
        $isRelay = strtoupper($method) === 'POST' && trim((string) parse_url($uri, PHP_URL_PATH), '/') === $this->path;
        // Read at most one byte past the relay's limit; a larger batch is dropped by the parser.
        $body = $isRelay ? (string) @file_get_contents('php://input', false, null, 0, BrowserTelemetry::MAX_BODY_BYTES + 1) : '';
        $response = $this->handle($method, $uri, $headers, $_COOKIE, $body);
        if ($response === null) {
            return false;
        }
        http_response_code($response['status']);
        foreach ($response['headers'] as $name => $value) {
            header($name . ': ' . $value);
        }
        echo $response['body'];
        return true;
    }
}
