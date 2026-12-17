<?php
// Only the CRM worker holds the private key. No user-provided headers or templates.
ini_set('display_errors', '0');
header('Content-Type: text/plain; charset=utf-8');
header('Cache-Control: no-store');
header('X-Robots-Tag: noindex');
function stopMail($status, $state) {
    $labels = array(200=>'OK', 400=>'Bad Request', 403=>'Forbidden', 405=>'Method Not Allowed', 503=>'Service Unavailable');
    header('HTTP/1.1 '.$status.' '.$labels[$status], true, $status);
    exit($state);
}
if ($_SERVER['REQUEST_METHOD'] !== 'POST') stopMail(405, 'method');
$signature = base64_decode(isset($_SERVER['HTTP_X_CR_SIGNATURE']) ? $_SERVER['HTTP_X_CR_SIGNATURE'] : '', true);
if (!$signature || strlen($signature) !== 384) stopMail(403, 'denied');
$key = <<<'KEY'
-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAiezSenVSRwLerVh5orNZ
MTDLC9Lvg30RrISbyI4Thf47utn0+R9wBJhbZDaku/kun6tX3gVcBsUI6unwnDp0
Ty77dSXIsKDcVDAMiu8meLOIRgBa7L3VvKhMXOVAfH+9Ga70PhEIu0NFfFraQ5hf
xgPuwwD/mnLcvp1NuDQ8vrSClCxhV8MLN1YLNi1K6JOynmoixJkBQbm8bb8nDiKz
I0oAecxKtQVQthnJbiK3ZSYX2RkmIsk7KlotjJBM/+fdqz3XWMUfL4Rn5Y2L3J6X
sV49/acFX1uGaafiiz55F4J+X1HdfPkuN13W6b+TYYQawRRnVyCzFqubjp9bzq2F
VEuGQdOolIJvYnO18bKXwOd4UCq5aVEDhIY7tKjWX8mAaaEvjfx+DiZXJmPxLs3D
twFMQfXta+TJkB6e1MaIGZdafwErcKHWEHuW3uf/VhJjnelHMsb18lI5J4j1uGe4
STooSKtJ+0uUngjtiueiSUzzKxviw5y7a5lschkjwKxPAgMBAAE=
-----END PUBLIC KEY-----
KEY;
$stream = fopen('php://input', 'rb');
$body = stream_get_contents($stream, 24577);
fclose($stream);
if (!$body || strlen($body) > 24576 || !function_exists('openssl_verify') ||
    openssl_verify($body, $signature, $key, 'sha256') !== 1) stopMail(403, 'denied');
$data = json_decode($body, true);
if (!isset($data['purpose'],$data['time'],$data['role']) || $data['purpose'] !== 'cr-meta-mail-v1'
    || !is_int($data['time']) || abs(time()-$data['time']) > 180) stopMail(403, 'expired');
if (!function_exists('mail')) stopMail(503, 'transport');
// Short-term replay protection. Firestore is the permanent record. Never store payloads here.
$dir = false;
// Some hosts restrict the system temp folder through open_basedir.
foreach (array(dirname(__FILE__).'/.mail-state',sys_get_temp_dir()) as $root) {
    $candidate = $root.'/cr-mail-'.substr(hash('sha256', __FILE__), 0, 24);
    if ((!@is_dir($candidate) && !@mkdir($candidate,0700) && !@is_dir($candidate)) ||
        @is_link($candidate) || !@is_writable($candidate) || (@fileperms($candidate) & 0077) !== 0) continue;
    $dir = $candidate;
    break;
}
if (!$dir) stopMail(503, 'storage');
$role = $data['role'];
if ($role === 'probe') stopMail(200, 'ready');
if (!isset($data['id'], $data['email']) || !in_array($role,array('notify','confirm'),true)
    || !preg_match('/^meta[a-f0-9]{64}$/D', $data['id']) ||
    preg_match('/[\x00-\x20,;<>]/', $data['email']) || !filter_var($data['email'], FILTER_VALIDATE_EMAIL))
    stopMail(400, 'invalid');
$id = $data['id'];
$contact = 'info@cistareseni.cz';
$ref = strtoupper(substr($id, 4, 10));
if ($role === 'confirm') {
    $to = $data['email'];
    $subject = 'Přijali jsme vaši poptávku';
    $text = "Dobrý den,\n\nděkujeme za poptávku přes formulář Čistá řešení. Zapsali jsme ji pod číslem $ref. Projdeme váš požadavek a ozveme se vám s dalším postupem.\n\nPokud chcete doplnit údaje o místě nebo přiložit fotografii zařízení, stačí odpovědět na tento e-mail.\n\nTým Čistá řešení\nWHITE ELEPHANT s.r.o.\n$contact\nhttps://www.cistareseni.cz/";
} else {
    $to = $contact;
    $subject = 'Nová poptávka z reklamy';
    $text = "Čistá řešení · poptávka $ref\n\n";
    foreach (array('topic'=>'Požadavek','name'=>'Jméno','phone'=>'Telefon','email'=>'E-mail','location'=>'Obec','postalCode'=>'PSČ','message'=>'Odpovědi') as $field=>$label) {
        if (isset($data[$field]) && is_string($data[$field]) && trim($data[$field]) !== '')
            $text .= $label.'   '.preg_replace('/[\x00-\x1F\x7F]+/u', ' ', trim($data[$field]))."\n";
    }
    $text .= "\nOtevřít v CRM\nhttps://www.cistareseni.cz/crm/#/poptavky/".$id;
}
$headers = "From: =?UTF-8?B?".base64_encode('Čistá řešení')."?= <web@cistareseni.cz>\r\nReply-To: ".$contact
    ."\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64";
$file = $dir.'/'.hash('sha256',$id.'-'.$role);
$fp = @fopen($file, 'c+');
if (!$fp || !flock($fp,LOCK_EX)) stopMail(503, 'lock');
$state = stream_get_contents($fp);
if ($state === 'S') stopMail(200, 'sent');
if ($state !== '') stopMail(503, 'uncertain');
if (fwrite($fp,'P') !== 1 || !fflush($fp)) stopMail(503, 'storage');
$ok = @mail($to, '=?UTF-8?B?'.base64_encode($subject).'?=', chunk_split(base64_encode($text)), $headers);
if (!$ok) {
    ftruncate($fp,0);
    stopMail(503,'transport');
}
rewind($fp);
if (fwrite($fp,'S') !== 1 || !fflush($fp)) stopMail(503, 'uncertain');
fclose($fp);
stopMail(200,'sent');
