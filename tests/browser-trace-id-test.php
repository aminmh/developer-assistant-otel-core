<?php

declare(strict_types=1);

/*
 * Checks for the trace ID a development back end gives the browser. No test framework needed:
 *
 *     php tests/browser-trace-id-test.php
 *
 * Exits non-zero on the first failed check.
 */

require dirname(__DIR__) . '/src/BrowserEndpoint.php';
require dirname(__DIR__) . '/src/BrowserTraceId.php';

use Indexr\Otel\Core\BrowserTraceId;

$checks = 0;
function check(bool $condition, string $message): void
{
    global $checks;
    $checks++;
    if (!$condition) {
        fwrite(STDERR, "FAIL: {$message}\n");
        exit(1);
    }
}

$trace = str_repeat('a', 32);
$page = 'http://localhost:4040';
$dev = ['APP_ENV' => 'dev'];

check(BrowserTraceId::headersFor($trace, $page, $dev) === ['Server-Timing' => 'dia;desc="' . $trace . '"', 'Timing-Allow-Origin' => $page], 'a page of another origin may read it');
check(BrowserTraceId::headersFor($trace, null, $dev) === ['Server-Timing' => 'dia;desc="' . $trace . '"'], 'a request of the same origin needs no permission');
foreach (['*', 'null', "http://a\r\nX: 1", 'http://a, http://b', "http://a\n", 'javascript:x', 7] as $origin) {
    check(!isset(BrowserTraceId::headersFor($trace, $origin, $dev)['Timing-Allow-Origin']), 'an odd origin gets no permission');
}
foreach (['local', 'development', 'test', 'testing', 'DEV'] as $name) {
    check(BrowserTraceId::headersFor($trace, $page, ['APP_ENV' => $name]) !== [], "{$name} is development");
}
foreach ([['APP_ENV' => 'prod'], ['APP_ENV' => 'production'], ['APP_ENV' => 'staging'], []] as $environment) {
    check(BrowserTraceId::headersFor($trace, $page, $environment) === [], 'nothing outside development, also when the environment is not known');
}
foreach (['', str_repeat('a', 31), strtoupper($trace), $trace . "\n", $trace . '"'] as $wrong) {
    check(BrowserTraceId::headersFor($wrong, $page, $dev) === [], 'only a trace ID goes in the header');
}
check(BrowserTraceId::headers(null, $page, $dev) === [], 'no span, no header');

echo "{$checks} checks passed\n";
