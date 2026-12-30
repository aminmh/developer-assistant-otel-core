<?php

declare(strict_types=1);

namespace Indexr\Otel\Core;

use OpenTelemetry\API\Trace\SpanContextInterface;

/**
 * Tells the browser which trace recorded its request, in development environments only.
 *
 * Developer Assistant's page inspector reads it, to show the stored request itself instead of one that fits in time.
 * It goes in `Server-Timing`, which the browser keeps with its own measurements: the application's JavaScript needs no
 * change, and a request from another origin needs no preflight and no `Access-Control-Expose-Headers`.
 */
final class BrowserTraceId
{
    public const METRIC = 'dia';

    /**
     * The response headers to add, or none: outside development, without a span, or when the sampler dropped it.
     *
     * @param mixed $origin The request's `Origin` header. Only that page may read the header of another origin.
     * @param array<string, string|false|null>|null $environment Read instead of the process environment (for tests).
     * @return array<string, string>
     */
    public static function headers(?SpanContextInterface $context, mixed $origin, ?array $environment = null): array
    {
        if ($context === null || !$context->isValid() || !$context->isSampled()) {
            return [];
        }
        return self::headersFor($context->getTraceId(), $origin, $environment);
    }

    /**
     * @param array<string, string|false|null>|null $environment
     * @return array<string, string>
     */
    public static function headersFor(string $traceId, mixed $origin, ?array $environment = null): array
    {
        if (preg_match('/\A[0-9a-f]{32}\z/D', $traceId) !== 1 || !BrowserEndpoint::isDevelopment($environment)) {
            return [];
        }
        $headers = ['Server-Timing' => self::METRIC . ';desc="' . $traceId . '"'];
        if (is_string($origin) && preg_match('~\Ahttps?://[A-Za-z0-9.\-\[\]:]{1,255}\z~D', $origin) === 1) {
            $headers['Timing-Allow-Origin'] = $origin;
        }
        return $headers;
    }
}
