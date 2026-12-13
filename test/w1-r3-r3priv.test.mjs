/** W1 第三轮脱敏写法。全部为合成文本，命令只作输入，不执行。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateMemoryPatch, validateMemorySaveInput } from '../src/core/memory-routing.mjs';
import {
  findCredentials, redactCredentials, redactCredentialsDeep, redactIndexSecrets, redactTriggerValuesInContext
} from '../src/core/privacy-redact.mjs';

const A = 'J8pfKz927Rt';
const B = 'ua3Nq5Tc8z';
const BOTH = A + ' ' + B;
const MASK = '[已脱敏:口令]';

function checkSecret(text, secret) {
  const found = findCredentials(text);
  assert.deepEqual(found.map(({ start, end }) => text.slice(start, end)), [secret], text);
  const expected = text.replace(secret, MASK);
  assert.equal(redactCredentials(text).text, expected, text);
  assert.equal(redactCredentialsDeep({ text }).value.text, expected, text);
  assert.equal(redactIndexSecrets(text), text.replace(secret, '[secret]'), text);
  assert.deepEqual(findCredentials(expected), [], text);
  assert.equal(validateMemorySaveInput({ type: 'reference', title: '样本', body: text }).code, 'SECRET_DETECTED', text);
  assert.equal(validateMemoryPatch({ reason: '写法复核', body: text }).code, 'SECRET_DETECTED', text);
}

function checkOrdinary(text) {
  assert.deepEqual(findCredentials(text), [], text);
  assert.equal(redactCredentials(text).text, text, text);
  assert.equal(redactCredentialsDeep({ text }).value.text, text, text);
  assert.equal(redactIndexSecrets(text), text, text);
  assert.equal(validateMemorySaveInput({ type: 'reference', title: '样本', body: text }).ok, true, text);
  assert.equal(validateMemoryPatch({ reason: '写法复核', body: text }).ok, true, text);
}

test('W1R3-31 sudo 无值开关后仍解析可执行文件，带值选项须跳过参数', () => {
  for (const prefix of [
    '写法：sudo --non-interactive', '命令: sudo --non-interactive', '先试 sudo --non-interactive',
    'sudo --non-interactive', 'sudo --login', 'sudo --preserve-env', 'sudo --stdin',
    'sudo --user root --non-interactive', '/usr/bin/sudo -n -u root', 'sudo --user=root --',
    'env APP_ENV=dev sudo -n', 'docker exec -it worker sudo --non-interactive',
    'kubectl exec worker -- sudo --non-interactive', 'ssh host sudo --non-interactive'
  ]) checkSecret(prefix + ' mysql -uroot -p' + A, A);
  checkSecret('sudo --non-interactive /usr/bin/curl -u svc:' + A, A);
  checkSecret('sudo -n env X=1 docker exec -i worker mysql -p' + A, A);
  checkOrdinary('sudo --user mongo ssh host -p 2222');
  checkOrdinary('sudo -u mysql ssh server -p 3306');
});

test('W1R3-32 主机、容器和选项的值不启用同名数据库命令，远程命令和容器内命令仍识别', () => {
  for (const text of [
    '写法：ssh mongo -p 2222', '命令: ssh mongo -p 2222', 'ssh -i "key file" mongo -p 2222',
    'ssh -o "ProxyCommand=nc -X 5" mongo -p 2222', 'docker exec --user "demo" mongo ssh host -p 2222',
    'docker run -e "X=foo && mysql" -p 3306 db', 'tool -n mongo -p 2222',
    'sqlcmd -Q "select -P 2222"', 'mysql -e "select -p12345"',
    'docker run -h mongo -p 27017 mongo', 'docker run -h "mongo" -p 27017 mongo',
    'docker run --hostname=mysql -p 3306 image', 'docker run --name "mongo" -p 27017 image',
    'docker run --name=mongo -p 27017 image', 'docker run --name=login -p 27017 image',
    'docker run -d --name login -p 5432 image', 'docker run --network mongo -p 27017 image',
    'docker run -v /tmp/mysql -p 3306 image', 'docker run -e DB_HOST=mysql -p 3306 image',
    'ssh mongo -p 2222', 'ssh -i cert.pem mysql -p 3306', 'ssh -l dev "mongo" -p 2222',
    'ssh -o ConnectTimeout=10 mysql -p 3306', 'sudo ssh mongo -p 2222', 'ssh user@mysql -p 2222',
    'docker exec -it mongo ssh host -p 2222', 'kubectl exec mongo -- ssh host -p 2222',
    'git tag mongo -p 1234', 'echo mysql -p 3306', 'scp sqlcmd -P 2222 host:/tmp',
    'mysql -h mongo -P 3306', 'psql -h mysql -p 5432', 'echo foo && ssh mongo -p 2222'
  ]) checkOrdinary(text);
  for (const prefix of [
    'ssh mongo', 'ssh -p 2222 mysql', 'docker exec -it mongo', 'docker exec --user root -it mysql',
    'docker compose exec -T mysql', 'kubectl exec -it mongo --', 'docker run --rm dbimage',
    'sudo -u mysql', 'ssh -l root testhost', 'echo ok &&', '数据库：'
  ]) checkSecret(prefix + ' mysql -uroot -p' + A, A);
  checkSecret('docker --context demo login -u svc -p ' + A, A);
  checkSecret('docker exec worker docker login -u svc -p ' + A, A);
  checkSecret('echo "mysql -p' + A + '"', A);
  checkSecret('ssh mongo "mysql -p' + A + '"', A);
});

test('W1R3-33 成对引号中的空白与命令分隔符均属于取值，前后文本保留', () => {
  checkSecret('sqlcmd -P "abc 123456"', 'abc 123456');
  checkSecret('DB_PASS="abc 123456"', 'abc 123456');
  for (const value of [BOTH, BOTH + '==', A + '  ' + B, A + ' ; ' + B, A + ' | ' + B, A + ' && ' + B, A + ' || ' + B, A + ';|' + B]) {
    for (const text of [
      'sqlcmd -U sa -P "' + value + '" -Q "select 1"', 'mysql -p\'' + value + '\' demo',
      'db --password="' + value + '"', 'DB_PASS="' + value + '"', 'dbPass=\'' + value + '\'',
      '密码是 "' + value + '"', '口令：“' + value + '”', '密码：' + '\x60' + value + '\x60',
      'sqlcmd -P \\"' + value + '\\"', 'DB_PASS=\\"' + value + '\\"',
      'dotnet user-secrets set Db:Password "' + value + '"', 'net user svc "' + value + '" /add',
      'schtasks /create /RP "' + value + '"', 'cmdkey /pass:"' + value + '"',
      'sqlcmd -P ' + '\x60' + value + '\x60', 'curl -u "svc:' + value + '" https://svc.invalid',
      'openssl pkcs12 -passout "pass:' + value + '" -export', 'openssl pkcs12 -passout pass:"' + value + '"'
    ]) checkSecret(text, value);
    checkSecret('curl -u svc:"' + value + '" https://svc.invalid', value);
    assert.equal(redactCredentialsDeep({ DB_PASS: value }).value.DB_PASS, MASK);
    assert.deepEqual(redactTriggerValuesInContext({}, ['-P "' + value + '"']), ['-P "' + MASK + '"']);
  }
  for (const text of [
    'DB_PASS="password is required"', 'password="enter a password"', '密码是 "please enter password"',
    'DB_PASS="getPassword(1, 2)"', 'DB_PASS="x === 42 && enabled"', 'DB_PASS="value || null"',
    'DB_PASS="process.env.DB_PASS || fallback"', 'password="{{ env.password }}"',
    '密码是 "<your password>"', 'sqlcmd -P "$env:DB_PASS"', 'sqlcmd -P "<password here>"',
    'sqlcmd -P "unclosed\necho -P 23456', 'secret="token expires in 30 days"'
  ]) checkOrdinary(text);
});

test('W1R3-34 XML 只在同一开始标签内配对键与取值，顺序、换行和额外属性不影响', () => {
  checkSecret('key="DbPassword" value="' + A + '"', A);
  for (const text of [
    '<add value="' + BOTH + '" key="DbPassword" />',
    '<add key="DbPassword"\n value="' + BOTH + '" />',
    '<add\nvalue = \'' + BOTH + '\'\r\n enabled="true" key = "DbPassword"/>',
    '<property value="' + BOTH + '" note="a > b" name="db.password" />',
    '<input type="hidden" value="' + BOTH + '" name="csrf_token">',
    '<add value=\\"' + BOTH + '\\" other=\\"ok\\" key=\\"DbPassword\\" />'
  ]) checkSecret(text, BOTH);
  for (const text of [
    '<add key="DbPassword"/><add value="' + A + '"/>',
    '<add value="' + A + '" />\n<add key="Password" />',
    '<input value="' + A + '" data-name="DbPassword" />',
    '<add note=\'key="DbPassword"\' value="' + A + '" />',
    '<add key="DbPassword" title=\'value="' + A + '"\'/>',
    '<add value="$env:DB_PASSWORD" key="DbPassword"/>',
    '<add value="' + A + '" key="LogLevel" />'
  ]) checkOrdinary(text);
  const two = '<add value="' + A + '" key="DbPassword"/><add key="Password"\n value="' + B + '"/>';
  assert.equal(redactCredentials(two).text, two.replace(A, MASK).replace(B, MASK));
});

test('W1R3-35 .pgpass 独占行完整替换末段，嵌入文字不跨过分隔空白', () => {
  const values = [
    BOTH, BOTH + '==', 'abc 123456', 'correct horse battery staple', A + '   ' + B, A + '\t' + B,
    A + '\\:abc ' + B, A + '\\ ' + B, ' ' + BOTH, A + ' ' + B + ' ' + A, A + ' ; | && ' + B
  ];
  for (const host of ['db.example.invalid', 'db', 'localhost', '*', 'db-primary', '127.0.0.1']) {
    for (const value of values) {
      for (const before of ['', '配置：', '说明\r\n  ']) {
        checkSecret(before + host + ':5432:shop\\:cn:svc:' + value + '\r\n下一行', value);
      }
    }
  }
  checkSecret('说明 db.example.invalid:5432:shop:svc:' + A + ' 下一段', A);
  for (const text of [
    '说明 db:5432:shop:svc:' + BOTH, 'db:123:42:user:' + BOTH, 'db:123:orders:42:' + BOTH,
    'db:5432:shop:svc:field:more ' + B, '#db:5432:shop:svc:' + BOTH,
    'db:5432:shop:svc:${DB_PASSWORD}', 'db:5432:shop:svc:{{ env.password }}'
  ]) checkOrdinary(text);
});

test('W1R3-36 按命令位置识别 curl 和 smbclient 路径，保留路径、用户名和普通参数', () => {
  for (const cmd of ['/usr/bin/curl', './curl', 'C:\\Tools\\curl.exe', '"C:\\Program Files\\curl.exe"', 'sudo /opt/curl', 'ssh host /bin/curl']) {
    checkSecret(cmd + ' -u svc:' + A + ' https://svc.invalid', A);
    checkSecret(cmd + ' --user="svc:' + BOTH + '" https://svc.invalid', BOTH);
    checkSecret(cmd + ' -u "svc:' + A + ' && ' + B + '"', A + ' && ' + B);
  }
  checkSecret('/usr/bin/smbclient //server/share -U svc%' + A, A);
  for (const text of [
    'echo /usr/bin/curl -u id:demo', 'tool --binary /usr/bin/curl -u id:demo',
    'tool --binary "C:/Program Files/curl.exe" -u 1000:1000',
    'docker run -h curl -u 1000:1000 image', 'docker run --name curl -u 1000:1000 image',
    'ssh curl -u id:demo', 'https://site.invalid/curl -u id:demo',
    '/usr/local/bin/curl-helper -u id:demo', '/usr/bin/curl -u "$USER:$PASSWORD"'
  ]) checkOrdinary(text);
});
