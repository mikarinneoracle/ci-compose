<?php
declare(strict_types=1);
// Apache starts piped log processes before dropping worker privileges.
// Open for every entry so the controller's log rotation never strands our writes.
$kind = ($argv[1] ?? '') === 'access' ? 'access' : 'error';
$file = getenv('APP_LOG_FILE') ?: '/var/log/ci-compose/autoscaler.log';
$warned = false;
while (($line = fgets(STDIN)) !== false) {
    $entry = ['source' => 'php-app', 'instance' => gethostname(),
        'timestamp' => gmdate('Y-m-d\TH:i:s\Z'), 'type' => 'APP_ERROR', 'level' => 'error'];
    if ($kind === 'access' && preg_match('/^(\S+) (\S+) HTTP\/\S+ (\d{3}) (\d+)$/D', trim($line), $parts)) {
        // Path only: do not capture query strings, headers, bodies or environment values.
        $entry += ['method' => $parts[1], 'path' => parse_url($parts[2], PHP_URL_PATH) ?: '/', 'status' => (int)$parts[3], 'durationUs' => (int)$parts[4]];
        $entry['type'] = 'APP_HTTP_REQUEST';
        $entry['level'] = $entry['status'] >= 500 ? 'error' : ($entry['status'] >= 400 ? 'warning' : 'info');
    } else {
        $entry['message'] = $kind === 'access' ? 'Unparseable HTTP access entry' : trim($line);
    }
    $json = json_encode($entry, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE) . "\n";
    fwrite($kind === 'access' ? STDOUT : STDERR, $json);
    // Static readiness probes are frequent; retain stdout but keep the shared log focused on application traffic.
    if (in_array($entry['path'] ?? '', ['/ready', '/health', '/health/'], true)) continue;
    $directory = dirname($file);
    if (!is_dir($directory)) @mkdir($directory, 0755, true);
    if (@file_put_contents($file, $json, FILE_APPEND | LOCK_EX) === false && !$warned) {
        fwrite(STDERR, "Application shared-file logging unavailable; stdout/stderr logging continues.\n");
        $warned = true;
    }
}
