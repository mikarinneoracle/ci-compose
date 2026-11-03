<?php
declare(strict_types=1);
header('Content-Type: application/json');
header('Cache-Control: no-store');
// Use Apache's local socket address, not the shared OCI hostname or client headers.
$instance = filter_var($_SERVER['SERVER_ADDR'] ?? '', FILTER_VALIDATE_IP) ?: gethostname();
header('X-Replica: ' . $instance);
function setting(string $name, int $default, int $min, int $max): int {
    $raw = getenv($name);
    $value = $raw === false ? $default : filter_var($raw, FILTER_VALIDATE_INT);
    if ($value === false || $value < $min || $value > $max) {
        http_response_code(500);
        echo json_encode(['error' => 'Invalid configuration: ' . $name]);
        exit;
    }
    return $value;
}
$idleMs = setting('IDLE_MS', 100, 0, 2000);
$workers = setting('APP_WORKERS', 1, 1, 8);
$maxWait = setting('MAX_WAIT_MS', 4000, 1, 10000);
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if ($_SERVER['REQUEST_METHOD'] !== 'GET') {
    http_response_code(405); echo json_encode(['error' => 'Use GET']); exit;
}
$result = ['instance' => $instance, 'idleMs' => $idleMs, 'workers' => $workers];
if ($path === '/work') {
    $start = hrtime(true);
    $lock = null;
    do {
        for ($slot = 0; $slot < $workers; $slot++) {
            $candidate = fopen('/tmp/ci-compose-work-' . $slot . '.lock', 'c');
            if ($candidate === false) { http_response_code(500); echo '{"error":"Work slot unavailable"}'; exit; }
            if (flock($candidate, LOCK_EX | LOCK_NB)) { $lock = $candidate; break; }
            fclose($candidate);
        }
        if ($lock !== null) break;
        if ((hrtime(true) - $start) / 1000000 >= $maxWait) {
            http_response_code(503); echo json_encode($result + ['error' => 'Work queue timeout']); exit;
        }
        usleep(2000);
    } while (true);
    try {
        usleep($idleMs * 1000);
        $result['elapsedMs'] = round((hrtime(true) - $start) / 1000000);
    } finally { flock($lock, LOCK_UN); fclose($lock); }
} elseif ($path === '/stats') {
    // Diagnostics for the lab only. No credentials, environment dump or phpinfo.
    $result['phpVersion'] = PHP_VERSION;
    $result['sessionUploadProgress'] = ini_get('session.upload_progress.enabled');
    $result['fileUploads'] = ini_get('file_uploads');
} elseif ($path !== '/') {
    http_response_code(404); echo '{"error":"Not found"}'; exit;
}
echo json_encode($result, JSON_UNESCAPED_SLASHES) . "\n";
