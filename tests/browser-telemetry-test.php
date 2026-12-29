<?php

declare(strict_types=1);

/*
 * Checks for the browser relay's validation and OTLP payload. No test framework needed:
 *
 *     php tests/browser-telemetry-test.php
 *
 * Exits non-zero on the first failed check.
 */

require dirname(__DIR__) . '/src/BrowserTelemetry.php';

use Indexr\Otel\Core\BrowserTelemetry;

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

$now = 1_766_000_000_000;
$trace = str_repeat('a', 32);
$page = str_repeat('1', 16);
$base = ['trace_id' => $trace, 'route' => '/orders/:id', 'start_ms' => $now - 5000, 'duration_ms' => 4000];

$body = json_encode(['v' => 1, 'frontend' => null, 'spans' => [
    $base + ['type' => 'page', 'span_id' => $page, 'lcp_ms' => 1800, 'inp_ms' => 320, 'cls' => 0.05, 'device' => 'mobile',
        'connection' => '3g', 'third_party_resources' => 4, 'third_party_resource_ms' => 900, 'first_party_script_ms' => 120,
        'third_party_script_ms' => 310],
    $base + ['type' => 'interaction', 'span_id' => str_repeat('2', 16), 'parent_span_id' => $page, 'duration_ms' => 320,
        'interaction_type' => 'pointer', 'input_delay_ms' => 40, 'processing_ms' => 230, 'presentation_ms' => 50],
    $base + ['type' => 'measure', 'span_id' => str_repeat('3', 16), 'parent_span_id' => $page, 'duration_ms' => 180,
        'measure_name' => 'app:grid.render'],
]]);
$batch = BrowserTelemetry::parse($body, $now);
check(count($batch['spans']) === 3, 'page, interaction, and measure spans are accepted');
[$pageSpan, $interaction, $measure] = $batch['spans'];
check($pageSpan['device'] === 'mobile' && $pageSpan['connection'] === '3g', 'page keeps device class and connection type');
check($pageSpan['third_party_resources'] === 4 && $pageSpan['third_party_script_ms'] === 310, 'page keeps attribution numbers');
check($interaction['interaction_type'] === 'pointer' && $interaction['processing_ms'] === 230, 'interaction keeps type and phases');
check($measure['measure_name'] === 'app:grid.render', 'measure keeps its name');

// Anything outside the fixed shapes is dropped: free-text words, wrong types, out-of-range numbers, and fields
// that belong to another span type.
$bad = json_encode(['v' => 1, 'spans' => [
    $base + ['type' => 'page', 'span_id' => $page, 'device' => 'iPhone 15', 'connection' => 'wifi', 'third_party_resources' => -1,
        'third_party_script_ms' => '310', 'interaction_type' => 'pointer', 'measure_name' => 'app:x'],
    $base + ['type' => 'interaction', 'span_id' => str_repeat('2', 16), 'parent_span_id' => $page, 'interaction_type' => 'scroll',
        'input_delay_ms' => 9_999_999, 'device' => 'mobile'],
    $base + ['type' => 'measure', 'span_id' => str_repeat('3', 16), 'parent_span_id' => $page, 'measure_name' => 'app:user=jo@x.io'],
    $base + ['type' => 'measure', 'span_id' => str_repeat('4', 16), 'parent_span_id' => $page],
    $base + ['type' => 'measure', 'span_id' => str_repeat('5', 16), 'measure_name' => 'app:orphan'],
]]);
$dropped = BrowserTelemetry::parse($bad, $now)['spans'];
check(count($dropped) === 2, 'measures without a valid name or a parent are dropped whole');
check(array_keys($dropped[0]) === ['type', 'trace_id', 'span_id', 'route', 'start_ms', 'duration_ms'], 'invalid page fields are dropped');
check(!isset($dropped[1]['interaction_type']) && !isset($dropped[1]['input_delay_ms']) && !isset($dropped[1]['device']),
    'invalid interaction fields are dropped');

$payload = BrowserTelemetry::payload($batch, ['indexer.project_id' => 'shop', 'indexer.revision_id' => 'rev_' . str_repeat('0', 31) . '1']);
$spans = $payload['resourceSpans'][0]['scopeSpans'][0]['spans'];
$attributes = static function (array $span): array {
    $out = [];
    foreach ($span['attributes'] as $attribute) {
        $out[$attribute['key']] = array_values($attribute['value'])[0];
    }
    return $out;
};
$pageAttributes = $attributes($spans[0]);
check($pageAttributes['browser.device.class'] === 'mobile' && $pageAttributes['browser.connection.type'] === '3g', 'page words are exported');
check($pageAttributes['browser.resources.third_party_count'] === '4' && $pageAttributes['browser.resources.third_party_ms'] === '900',
    'resource numbers are exported as OTLP integers');
check($pageAttributes['browser.script.first_party_ms'] === '120' && $pageAttributes['browser.script.third_party_ms'] === '310',
    'script numbers are exported');
$interactionAttributes = $attributes($spans[1]);
check($interactionAttributes['browser.interaction.type'] === 'pointer'
    && $interactionAttributes['browser.interaction.input_delay_ms'] === '40'
    && $interactionAttributes['browser.interaction.presentation_ms'] === '50', 'interaction attributes are exported');
check($spans[2]['name'] === 'browser.measure' && $attributes($spans[2])['browser.measure.name'] === 'app:grid.render'
    && $spans[2]['parentSpanId'] === $page, 'a measure becomes a browser.measure child span');

// The existing shape is unchanged.
$old = BrowserTelemetry::parse(json_encode(['v' => 1, 'spans' => [
    $base + ['type' => 'error', 'span_id' => str_repeat('6', 16), 'parent_span_id' => $page, 'error_type' => 'TypeError'],
]]), $now)['spans'];
check($old[0]['error_type'] === 'TypeError' && !isset($old[0]['measure_name']), 'error spans keep their old shape');

echo "{$checks} checks passed\n";
