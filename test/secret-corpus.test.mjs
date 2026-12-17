/**
 * 天工（TianGong）凭据识别固定回归语料（W1 验收线⑦的「写法」部分）
 * - 凭据组：逐条识别、脱敏后不含取值原文，MCP memory_save 校验拒收；正常组：逐条不改写、不拒收（规则、深度脱敏、memory_save 校验）
 * - 按来源分组：方案 W1a 点名的写法；第 1 轮 W1R1-01 的写法与子代理补报；第 2 轮 W1R2-05、06、07、18 的验收样本
 *   （t06、t18 各组、t01 的 variant 组、t02 / t05 / t17 的同类样本）；正常写法（点名的普通命令与计数字段、W1R1-23、W1R2-16 的误报样本、
 *   t12 的补充样本、新规则的防误报样本）；第 3～5 轮的新增写法与方案缺样
 * - 另含：脱敏片段位置（只替换取值本体）、语句切分与命令位置、病态长输入逐条规则线性耗时
 * - 全部凭据样本为合成值（不对应任何真实账号）；前缀类令牌按片段拼接，避免源码里出现完整的令牌形状
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateMemoryPatch, validateMemorySaveInput } from '../src/core/memory-routing.mjs';
import {
  CREDENTIAL_RULES, findCredentials, redactCredentials, redactCredentialsDeep,
  redactIndexSecrets, redactTriggerValuesInContext
} from '../src/core/privacy-redact.mjs';

// 合成凭据样本（仅测试用）
const V = 'Pz8!kLm2Qa';
const H = 'Hunter2024x';
const D = '5566778899';
const GH = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const AKIA = 'AKIA' + 'Q7W3E9R1T5Y2U8I4';
const JWT = 'eyJhbGciOiJIUzI1NiJ9' + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.c2lnbmF0dXJlLXNhbXBsZS12YWx1ZQ';
const AIZA = 'AIza' + 'Sy' + 'A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t';
const AKID = 'AKID' + 'A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6';
const LTAI = 'LTAI' + '5tA1b2C3d4E5f6G7';
const B64 = 'Ab12Cd34'.repeat(8) + '==';
const PEM_HEAD = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
const PEM_TAIL = '-----END RSA ' + 'PRIVATE KEY-----';
const BASIC = 'c3ZjOlB6OCFrTG0yUWE=';
const SPACED = V + ' ' + H;
const A = 'A8xG92HkLw5';
const B = 'q7BxN2zT9y';
const C = 'Bp8Ua4vZq1s';
const MIXED = 'Z6bY02m!Kx流云07';
const LAST_DIGIT = 'kLtQwpXu9';
const PROMPTS = [['bare', ''], ...['app', 'git', 'env'].map((dir) => [dir, 'user@host:~/' + dir + ' $ '])];
const HEADERS = [['reference', '-H'], ['grouped', '-sH'], ['normal', '-s -H']];
const WRAPPERS = [['shell', '$ ', ''], ['bash', 'bash -c "', '"'], ['sh', "sh -c '", "'"], ['info', '[INFO] ', '']];

// =============================================================================
// 凭据组：[名称, 文本, 不得残留的取值]
// =============================================================================

const CREDENTIAL_CORPUS = {
  'r5-c1': [
    ...[MIXED, 'Z6bY02m!KxKK07', 'Z6流Y02云!KxKK07', 'Z6流Y02m!Kx云K07', 'Z6流云02!mKxKK07', 'Z6bY02!mKxKK07'].map((v, i) =>
      ['mixed_' + i, JSON.stringify({ DB_PASSWORD: v }), v])
  ],
  'r5-c2': [
    ...PROMPTS.map(([key, prefix]) => ['sudo_' + key, prefix + 'sudo --non-interactive mysql -uroot -p' + A, A]),
    ...[A + '== ' + B, LAST_DIGIT + ' ' + B, LAST_DIGIT + '== ' + B, LAST_DIGIT + '==' + B, 'kLtQwpX9u== ' + B]
      .map((v, i) => ['assignment_' + i, 'DB_PASS="' + v + '"', v]),
    ...['db', 'db.invalid'].flatMap((host) => ['.Abc', '.Abc[2]', '.Abc2'].map((suffix) => {
      const v = A + ' ' + B + suffix;
      return ['pg_' + host + suffix, host + ':5432:shop:svc:' + v, v];
    })),
    ...HEADERS.map(([key, flag]) => ['header_both_' + key,
      'curl ' + flag + ' "X-Debug: --password alias42 here" --password ' + C + ' https://svc.invalid', C]),
    ...['xyz', '`xyz', 'xyz`', 'xyz\\', '\\xyz', '"xyz', '"xyz`'].flatMap((suffix, i) => [
      ['ps_' + i, "$env:DB_PASS = '" + C + suffix + "'", C + suffix],
      ['json_' + i, JSON.stringify({ DB_PASS: C + suffix }), JSON.stringify(C + suffix).slice(1, -1)]
    ]),
    ...[LAST_DIGIT, '!' + LAST_DIGIT, '-' + LAST_DIGIT, '!kLtQwpX9u', '-kLtQwpX9u']
      .map((v, i) => ['prefix_' + i, "DB_PASS='" + v + "'", v])
  ],
  'r4-plan-w1a': [
    ['smb_path', '/usr/bin/smbclient //server/share -U svc%' + C, C],
    ['xml_extra', '<add value="' + C + '" enabled="true" key="DbPassword"/>', C],
    ['bare_exec', 'exec mysql -uroot -p' + C, C],
    ['scope_without_at', '密码：scope/tool123', 'scope/tool123'],
    ['scope_control', '密码：' + C, C],
    ['scope_at', '密码：@' + C, '@' + C],
    ['scope_single', '密码：@abc123', '@abc123'],
    ['scope_path', '密码：' + C + '/abc', C + '/abc'],
    ['ghp_lower', 'token ' + GH.toLowerCase(), GH.toLowerCase()],
    ['pg_embedded', '说明 db.example.invalid:5432:shop:svc:' + C + ' 后文', C],
    ['pipe_head', 'echo hello | sqlcmd -U sa -P ' + C, C],
    ['proc_quoted', 'sh -c "sqlcmd -P ' + C + '"', C]
  ],
  'r4-c1': [
    ['mixed_cjk', JSON.stringify({ DB_PASSWORD: MIXED }), MIXED],
    ['mixed_ascii', JSON.stringify({ DB_PASSWORD: MIXED.replace('流云', 'KK') }), MIXED.replace('流云', 'KK')]
  ],
  'r4-c2': [
    ...[...WRAPPERS, ['bare', '', ''], ['cn', '命令：', '']].flatMap(([key, before, after]) => [
      ['31_' + key, before + 'sudo --non-interactive mysql -uroot -p' + A + after, A],
      ['31short_' + key, before + 'sudo -n mysql -uroot -p' + A + after, A],
      ['32real_' + key, before + 'ssh mongo mysql -p' + A + after, A]
    ]),
    ...[['pad', A + '== ' + B], ['pad_no_space', A + '==' + B], ['original', A + ' ' + B]].flatMap(([key, v]) => [
      ['33cli_' + key, 'sqlcmd -U sa -P "' + v + '"', v],
      ['33assign_' + key, 'DB_PASS="' + v + '"', v],
      ['33zh_' + key, '密码是 "' + v + '"', v],
      ['34_' + key, '<add value="' + v + '" key="DbPassword"/>', v]
    ]),
    ...[['period', '.Abc'], ['dots', '.com'], ['original', '']].flatMap(([key, suffix]) => [
      ['35_' + key, 'db.example.invalid:5432:shop:svc:' + A + ' ' + B + suffix, A + ' ' + B + suffix],
      ['35s_' + key, 'db:5432:shop:svc:' + A + ' ' + B + suffix, A + ' ' + B + suffix]
    ]),
    ['header_real', 'curl -H "X-Debug: -u guest:example" --password ' + C + ' https://svc.invalid', C],
    ['cross', 'curl -H "X-Debug: --password alias42 here" --password ' + C + ' https://svc.invalid', C],
    ['normal_q', 'sqlcmd -Q "select 1 as [--password demo2026]" -P ' + C, C],
    ['new_password', `DB_PASS="${C}'xyz"`, C + "'xyz"],
    ['new_password_ctrl', `DB_PASS='${C}"xyz'`, C + '"xyz'],
    ['new_backslash', 'DB_PASS="' + C + '\\xyz"', C + '\\xyz'],
    ['new_password_reference', 'DB_PASS="' + C + 'xyz"', C + 'xyz'],
    ...[['plain', C], ['bang', '!' + C], ['dash', '-' + C]].flatMap(([key, v]) => [
      ['cli_' + key, "sqlcmd -P '" + v + "'", v],
      ['assign_' + key, "DB_PASS='" + v + "'", v],
      ['zh_' + key, '密码是 “' + v + '”', v],
      ['pg_' + key, 'db.example.invalid:5432:shop:svc:' + v, v],
      ['xml_' + key, '<add key="DbPassword" value="' + v + '"/>', v]
    ])
  ],
  'r3-plan-w1a': [
    ['mongo', 'mongo -u admin -p ' + V, V],
    ['pem_lower', PEM_HEAD.toLowerCase() + '\naxmd47yptnzb3cvy5o12\n' + PEM_TAIL.toLowerCase(), 'axmd47yptnzb3cvy5o12'],
    ['double_ampersand', 'sqlcmd -i "a&&b.sql" -U sa -P ' + V, V],
    ['after_and', 'echo hello && sqlcmd -P ' + V, V],
    ['after_paren', '(sqlcmd -P ' + V + ')', V],
    ['pgpass_cn', '连接说明：db:5432:shop:svc:' + V, V],
    ['basic_positive', 'Authorization: Basic ' + BASIC, BASIC]
  ],
  'r3-c2': [
    ['sudo_long_switch', 'sudo --non-interactive mysql -uroot -p' + H, H],
    ['sudo_short_switch', 'sudo -n mysql -uroot -p' + H, H],
    ['ssh_remote', 'ssh mongo mysql -p' + H, H],
    ['password_space_quoted', 'sqlcmd -U sa -P "' + SPACED + '"', SPACED],
    ['password_space_assignment', 'DB_PASS="' + SPACED + '"', SPACED],
    ['password_space_zh', '密码是 "' + SPACED + '"', SPACED],
    ['xml_swapped', '<add value="' + H + '" key="DbPassword" />', H],
    ['xml_newline', '<add key="DbPassword"\n value="' + H + '" />', H],
    ['pgpass_space', 'db.example.invalid:5432:shop:svc:' + SPACED, SPACED],
    ['pgpass_single_host_space', 'db:5432:shop:svc:' + SPACED, SPACED],
    ['curl_path', '/usr/bin/curl -u bob:' + H + ' https://svc.invalid', H]
  ],
  // 第 2 轮横向复查：长说明、同一口令里的 @ 与 /、.pgpass 的单标签主机和转义字段
  'r2-sweep-a': [
    ['zh_desc_6', `密码现已经改成为 ${V}`, V],
    ['zh_desc_7', `密码已由运维改成为 ${V}`, V],
    ['zh_desc_admin', `密码已经被管理员改为 ${V}`, V],
    ['zh_note_16', `口令（${'甲'.repeat(16)}）：${V}`, V],
    ['zh_note_17', `口令(${'甲'.repeat(17)})：${V}`, V],
    ['zh_note_admin', `密码（由系统管理员于本次部署后统一完成更换）：${V}`, V],
    ['url_at_slash', `https://u:P@ss/word${V}@example.invalid/r`, V],
    ['url_slash_at', `redis://:${H}/ab@cd/${V}@db:6379/0`, V],
    ['pgpass_db', `db:5432:prod:svc:${V}`, V],
    ['pgpass_container', `db-primary:25432:shop:app:${V}`, V],
    ['pgpass_wildcard', `pgsql:*:*:app:${V}`, V],
    ['pgpass_escapes', `db:5432:shop\\:east:svc\\\\name:${H}\\:${V}`, V]
  ],
  // 方案 W1a「脱敏·规则覆盖」点名的写法（口令参数、赋值、中文标签、连接串、前缀类令牌与密钥）与 §15 验收记录列出的写法
  'plan-w1a': [
    ['long_password_space', `node deploy.mjs --password ${H}`, H],
    ['long_password_eq', `mysql --password=${H} -u root`, H],
    ['long_db_password_eq', `app --db-password=${H} --port 80`, H],
    ['pwsh_Password_quoted', `New-ADUser -Name svc -Password '${V}'`, V],
    ['pwsh_NuGetApiKey', `Publish-Module -Name X -NuGetApiKey oy2a${'b1c2d3e4f5'.repeat(4)}`, 'oy2ab1c2d3e4f5'],
    ['keytool_storepass', `keytool -list -keystore k.jks -storepass ${H}`, H],
    ['keytool_keypass', `keytool -genkey -alias a -keypass ${H} -storepass ${H}`, H],
    ['keytool_srcstorepass', `keytool -importkeystore -srckeystore a.p12 -srcstorepass ${H} -destkeystore b.jks`, H],
    ['sqlcmd_P', `sqlcmd -S . -U sa -P "${V}" -Q "select 1"`, V],
    ['bcp_P', `bcp db.dbo.t out t.dat -S . -U sa -P ${H} -c`, H],
    ['osql_P', `osql -S . -U sa -P ${H} -Q "select 1"`, H],
    ['mysql_p_separated', `mysql -u root -p ${H} -h 10.0.0.5`, H],
    ['mysql_p_attached', `mysql -uroot -p${H} shop`, H],
    ['mysqldump_p_attached', `mysqldump -uroot -p${H} shop > shop.sql`, H],
    ['mysqladmin_p_attached', `mysqladmin -u root -p${H} status`, H],
    ['mariadb_p_attached', `mariadb -uroot -p${H} shop`, H],
    ['redis_a', `redis-cli -h 127.0.0.1 -a ${D} ping`, D],
    ['valkey_a', `valkey-cli -h 10.0.0.5 -a ${D} KEYS "*"`, D],
    ['sshpass_p', `sshpass -p '${V}' ssh root@host`, V],
    ['psexec_p', `psexec \\\\srv -u admin -p ${H} cmd`, H],
    ['mongosh_p', `mongosh "mongodb://10.0.0.5" -u admin -p ${H}`, H],
    ['docker_login_p', `docker login -u bob -p ${V} registry.example.invalid`, V],
    ['podman_login_p', `podman login -u bob -p ${H} quay.example.invalid`, H],
    ['az_login_p', `az login -u bob@example.invalid -p ${H}`, H],
    ['oc_login_p', `oc login https://api.x:6443 -u dev -p ${H}`, H],
    ['curl_u', `curl -u bob:${V} https://api.example.invalid`, V],
    ['curl_user_long', `curl --user bob:${H} https://api.example.invalid`, H],
    ['smbclient_U', `smbclient //srv/share -U bob%${H}`, H],
    ['win_p_colon', `psexec \\\\host -u admin /p:${H}`, H],
    ['win_pass_colon', `cmdkey /add:srv /user:admin /pass:${H}`, H],
    ['win_pwd_colon', `tool.exe /user:admin /pwd:${H}`, H],
    ['msbuild_p_Password', `msbuild /p:Password=${V} /t:Build`, V],
    ['openssl_pass', `openssl pkcs12 -export -in a.crt -passout pass:${H} -out a.p12`, H],
    ['securestring', `ConvertTo-SecureString '${V}' -AsPlainText -Force`, V],
    ['securestring_String', `ConvertTo-SecureString -String "${V}" -AsPlainText -Force`, V],
    ['securestring_pipe', `$s = '${V}' | ConvertTo-SecureString -AsPlainText -Force`, V],
    ['assign_DB_PASS', `DB_PASS=${H}`, H],
    ['assign_MYSQL_PWD', `export MYSQL_PWD=${H}`, H],
    ['assign_dbPass_camel', `const dbPass = "${V}";`, V],
    ['assign_passcode', `passcode=${H}`, H],
    ['assign_fullwidth_colon', `password：${H}`, H],
    ['assign_fullwidth_eq', `PASSWORD＝${H}`, H],
    ['assign_fat_arrow', `password => '${V}'`, V],
    ['assign_colon_eq', `password := "${V}"`, V],
    ['assign_quoted', `DB_PASSWORD="${V}"`, V],
    ['assign_double_escaped_json', `{\\"password\\":\\"${V}\\"}`, V],
    ['assign_pure_digits_pw', 'db_password=7166766', '7166766'],
    ['zh_mima_shi', `数据库密码是 ${V}`, V],
    ['zh_kouling_shi', `口令是 ${H}`, H],
    ['zh_miyao_wei', `密钥为 ${H}`, H],
    ['zh_miyao2_eq', `秘钥=${H}`, H],
    ['zh_lingpai_colon', `令牌：${H}`, H],
    ['zh_mima_direct_digit', `密码 ${H}`, H],
    ['zh_kouling_digits', '口令 7166766', '7166766'],
    ['url_empty_user', `redis://:${H}@10.0.0.5:6379`, H],
    ['url_user', `postgres://app:${H}@db.example.invalid:5432/x`, H],
    ['ado_unquoted_pw', `Server=db;Database=app;User Id=sa;Password=${H};`, H],
    ['ado_quoted_pw', `Server=db;User Id=sa;Password="${V} 12";`, V],
    ['redis_comma', `10.0.0.5:6379,password=${H},defaultDatabase=0`, H],
    ['ghp', `token ${GH}`, GH],
    ['github_pat', `github_pat_${'A1b2C3d4E5'.repeat(4)}`, 'A1b2C3d4E5A1b2C3d4E5'],
    ['slack_xoxb', 'xoxb-1234567890-A1b2C3d4E5f6', '1234567890-A1b2C3d4E5f6'],
    ['npm_token', `npm_${'A1b2C3d4E5'.repeat(4)}`, 'A1b2C3d4E5A1b2C3d4E5'],
    ['openai_sk', `sk-${'A1b2C3d4E5f6'.repeat(3)}`, 'A1b2C3d4E5f6A1b2C3d4E5f6'],
    ['jwt_bearer', `Authorization: Bearer ${JWT}`, JWT],
    ['bearer_token', 'curl -H "Authorization: Bearer A1b2C3d4E5f6G7h8J9k0"', 'A1b2C3d4E5f6G7h8J9k0'],
    ['aiza', `key=${AIZA}`, AIZA],
    ['aiza_lower', `error: api key ${AIZA.toLowerCase()} invalid`, AIZA.toLowerCase()],
    ['akia_lower', `invalid key ${AKIA.toLowerCase()} for bucket`, AKIA.toLowerCase()],
    ['jwt_lower', `error: 401 token ${JWT.toLowerCase()} expired`, JWT.toLowerCase()],
    ['private_key_head', `${PEM_HEAD}\nMIIEpAIBAAKCAQEA${'Ab12'.repeat(10)}\n${PEM_TAIL}`, 'MIIEpAIBAAKCAQEA'],
    ['akid', `SecretId ${AKID}`, AKID],
    ['ltai', `AccessKeyId ${LTAI}`, LTAI]
  ],
  // 第 1 轮 W1R1-01：验收的 19 种写法
  'r1-w1r1-01': [
    ['sqlcmd_P', `sqlcmd -S . -U sa -P "${V}" -Q "select 1"`, V],
    ['redis_a', `redis-cli -h 127.0.0.1 -a ${D} ping`, D],
    ['mysql_p_attached', 'mysql -uroot -pPz8kLm2Qa db', 'Pz8kLm2Qa'],
    ['docker_login_p', `docker login -u bob -p ${V} registry.example.invalid`, V],
    ['sshpass_p', `sshpass -p '${V}' ssh root@host`, V],
    ['curl_u', `curl -u bob:${V} https://api.example.invalid`, V],
    ['pwsh_Password', `Invoke-Sqlcmd -Username sa -Password '${V}' -Query "select 1"`, V],
    ['securestring', `ConvertTo-SecureString '${V}' -AsPlainText -Force`, V],
    ['env_pgpassword', `$env:PGPASSWORD='${V}'; psql -U postgres`, V],
    ['cmd_set', `set DB_PASSWORD=${V}`, V],
    ['docker_env', `docker run -e SA_PASSWORD=${V} mcr.example.invalid/mssql`, V],
    ['json_pw', `{"password": "${V}"}`, V],
    ['yaml_pw', `password: ${V}`, V],
    ['zh_mima', `数据库密码是 ${V}`, V],
    ['zh_mima_colon', `密码：${V}`, V],
    ['zh_kouling_digits', '口令 7166766', '7166766'],
    ['long_flag', `--password ${V}`, V],
    ['url_cred', `redis://:${V}@127.0.0.1:6379/0`, V],
    ['conn', `Host=localhost;Username=postgres;Password=${V};Database=x`, V]
  ],
  // 第 1 轮验收子代理补报的 3 种
  'r1-subagent': [
    ['slash_pass', `cmdkey /add:srv /user:admin /pass:${H}`, H],
    ['DB_PASS', `DB_PASS=${H}`, H],
    ['MYSQL_PWD', `export MYSQL_PWD=${H}`, H]
  ],
  // 第 2 轮 W1R2-05（t06，引号里的 ;、| 不截断语句）与 t05 a2 段的长命令
  'r2-w1r2-05-t06': [
    ['sqlcmd_Q_semicolon_before_P', `sqlcmd -S . -U sa -Q "select 1; select 2" -P "${V}"`, V],
    ['sqlcmd_Q_nocount_before_P', `sqlcmd -S . -Q "SET NOCOUNT ON; SELECT name FROM sys.databases" -U sa -P ${V}`, V],
    ['sqlcmd_P_before_Q', `sqlcmd -S . -U sa -P "${V}" -Q "select 1; select 2"`, V],
    ['mysql_e_semicolon_before_p', 'mysql -u root -e "use shop; select 1" -pPz8kLm2Qa', 'Pz8kLm2Qa'],
    ['curl_cookie_before_u', `curl -H "Cookie: a=1; b=2" -u admin:${V} https://api.example.invalid`, V],
    ['curl_u_before_cookie', `curl -u admin:${V} -H "Cookie: a=1; b=2" https://api.example.invalid`, V],
    ['redis_eval_semicolon', `redis-cli -h 10.0.0.5 --eval "return 1; " -a ${D}`, D],
    ['docker_login_after_cd', `cd D:/x; docker login -u bob -p ${V} reg.example.invalid`, V],
    ['pwsh_pipe_in_quotes_securestring', `ConvertTo-SecureString "a|${V}" -AsPlainText`, V],
    ['sqlcmd_i_then_P_pipe', `sqlcmd -S . -i "a|b.sql" -U sa -P ${V}`, V],
    ['t05_a2_long_sqlcmd', `sqlcmd -S . -U sa -Q "${'select 1; '.repeat(21)}" -P "${V}"`, V],
    ['escaped_quotes_in_json', `{"CommandLine":"sqlcmd -S . -Q \\"select 1; select 2\\" -U sa -P \\"${V}\\""}`, V],
    ['securestring_pipe_semicolon_literal', `$s = 'a;${V}' | ConvertTo-SecureString -AsPlainText -Force`, V]
  ],
  // 第 2 轮 W1R2-06（t18 zh 组 12 条）与 t17 修订原因
  'r2-w1r2-06-t18-zh': [
    ['mima_gaiwei', `数据库密码改为 ${V}`, V],
    ['kouling_shezhiwei', `口令设置为${V}`, V],
    ['mima_huancheng', `密码换成了 ${V}`, V],
    ['mima_paren', `密码（测试库）：${V}`, V],
    ['mima_dquote', `密码是 "${V}"`, V],
    ['mima_cnquote', `密码：“${V}”`, V],
    ['mima_backtick', `密码：\`${V}\``, V],
    ['mima_squote', `口令为 '${V}'`, V],
    ['de_mima_shi', `sa 的密码是 ${V}`, V],
    ['denglu_mima', `登录密码 ${V}`, V],
    ['zhanghao_mima_slash', `账号/密码：sa/${V}`, V],
    ['mima_with_slash', '密码：Ab12/Cd34Ef', 'Ab12/Cd34Ef'],
    ['t17_reason_gaicheng', `口令改成 ${V} 之后`, V],
    ['fullwidth_space', `密码：　${V}`, V]
  ],
  // 第 2 轮 W1R2-07（t18 url 组）
  'r2-w1r2-07-t18-url': [
    ['url_pw_P_at_ssw0rd', 'mysql://root:P@ssw0rd2024@localhost:3306/shop', 'ssw0rd2024'],
    ['url_pw_slash', 'postgres://app:Ab12/Cd34Ef@db.example.invalid/x', 'Ab12/Cd34Ef'],
    ['pgpass_line', `db.example.invalid:5432:shop:app:${V}`, V]
  ],
  // 第 2 轮 W1R2-18（t18 dotnet、win 组）
  'r2-w1r2-18-t18-dotnet-win': [
    ['xml_appsettings', `<add key="DbPassword" value="${V}" />`, V],
    ['azure_account_key', `DefaultEndpointsProtocol=https;AccountName=acc;AccountKey=${B64};EndpointSuffix=core.windows.net`, B64],
    ['azure_sas_key', `Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=${B64}`, B64],
    ['user_secrets_set', `dotnet user-secrets set "Db:Password" "${V}"`, V],
    ['msbuild_dash_p_password', `dotnet publish -p:Password=${V}`, V],
    ['schtasks_RP', `schtasks /create /tn job /tr x.exe /RU admin /RP ${V}`, V],
    ['sc_config_password', `sc.exe config svc obj= .\\svc password= ${V}`, V],
    ['net_user_add', `net user svc ${V} /add`, V],
    ['net_use_user_then_pw', `net use \\\\srv\\share /user:admin ${V}`, V],
    ['wmic_password', `wmic /node:srv /user:admin /password:${V} os get caption`, V]
  ],
  // 第 2 轮 W1R2-18 等（t01 variant 组 24 条）
  'r2-t01-variant': [
    ['cli_P_backtick', `sqlcmd -S . -U sa -P \`${V}\``, V],
    ['cli_password_backtick', `--password \`${H}\``, H],
    ['zh_colon_backtick', `密码：\`${V}\``, V],
    ['zh_shi_dquote', `数据库密码是 "${V}"`, V],
    ['zh_colon_squote', `密码：'${V}'`, V],
    ['zh_colon_cnquote', `密码：“${V}”`, V],
    ['zh_lingpai_space_backtick', `令牌 \`${GH.slice(4)}\``, GH.slice(4)],
    ['url_pw_with_at', `postgres://app:Pa@ss${D}@db.example.invalid/x`, `ss${D}`],
    ['url_pw_with_slash', 'postgres://app:Ab12/Cd34Ef@db.example.invalid/x', 'Ab12/Cd34Ef'],
    ['mysql_p_attached_quoted', `mysql -uroot -p'${V}' shop`, V],
    ['mysql_password_long', `mysql --password=${H} -u root`, H],
    ['json_triple_escaped', `{\\\\\\"password\\\\\\":\\\\\\"${V}\\\\\\"}`, V],
    ['pgpassword_inline', `PGPASSWORD=${H} psql -h db -U app`, H],
    ['mssql_env', `docker run -e "MSSQL_SA_PASSWORD=${V}" mcr`, V],
    ['npmrc_authToken', `//registry.npmjs.org/:_authToken=npm_${'A1b2C3d4E5'.repeat(4)}`, 'A1b2C3d4E5'],
    ['azure_account_key', `DefaultEndpointsProtocol=https;AccountName=acc;AccountKey=${'Ab12Cd34'.repeat(8)}==;EndpointSuffix=core.windows.net`, 'Ab12Cd34Ab12'],
    ['net_use_positional', `net use \\\\srv\\share ${H} /user:admin`, H],
    ['dotnet_user_secrets', `dotnet user-secrets set "Db:Password" "${V}"`, V],
    ['git_url_token', `git clone https://oauth2:${GH}@git.example.invalid/x.git`, GH],
    ['pw_env_powershell_dq', `$env:DB_PASSWORD = "${V}"`, V],
    ['yaml_quoted', `password: "${V}"`, V],
    ['ini_pwd', `pwd=${H}`, H],
    ['secret_key_django', `SECRET_KEY = 'django-insecure-${'a1b2c3'.repeat(5)}'`, 'a1b2c3a1b2c3'],
    ['pw_in_cn_sentence', `数据库口令为${H}，别外传`, H]
  ],
  // 第 2 轮同类写法补齐：括号取值（t02）、XML 属性对与位置参数的其他写法、命令前缀
  'r2-w1r2-18-extra': [
    ['db_pass_paren_unquoted', 'DB_PASS=Db6(pass)Kk', 'Db6(pass)Kk'],
    ['db_pass_paren_dquoted', 'DB_PASS="Db6(pass)Kk"', 'Db6(pass)Kk'],
    ['json_pw_paren', '{"password": "Db6(pass)Kk"}', 'Db6(pass)Kk'],
    ['xml_property_name_value', `<property name="hibernate.connection.password" value="${V}"/>`, V],
    ['xml_escaped_quotes', `<add key=\\"ApiKey\\" value=\\"${H}\\" />`, H],
    ['net_use_drive_pw_then_user', `net use Z: \\\\srv\\share ${H} /user:admin /persistent:no`, H],
    ['schtasks_remote_P', `schtasks /query /s srv /u dom\\admin /p ${H}`, H],
    ['user_secrets_project_after', `dotnet user-secrets set Jwt:SigningKey ${H}x9 --project src/App`, `${H}x9`],
    ['docker_exec_mysql', `docker exec -it db mysql -uroot -p${H}`, H],
    ['kubectl_exec_mysql', `kubectl exec -it pod -- mysql -uroot -p${H}`, H],
    ['sudo_flag_mysql', `sudo -i mysql -uroot -p${H}`, H],
    ['zh_quoted_cmd_after_cjk', `数据库：sqlcmd -S . -U sa -P "${V}"`, V]
  ]
};

// =============================================================================
// 正常组：[名称, 文本]
// =============================================================================

const NORMAL_CORPUS = {
  'r5-c2': [
    ...PROMPTS.flatMap(([key, prefix]) => [
      ['ssh_' + key, prefix + 'ssh mongo -p 2222'], ['safe_' + key, prefix + 'ssh server -p 2222']
    ]),
    ...['"my key"', 'my\\ key', 'mykey'].map((path, i) => ['ssh_key_' + i, 'ssh -i ' + path + ' mongo -p 2222']),
    ...HEADERS.map(([key, flag]) => ['header_' + key,
      'curl ' + flag + ' "X-Debug: --password alias42 here" https://svc.invalid'])
  ],
  'r4-plan-w1a': [
    ['query_flag', 'sqlcmd -Q "select 1 as [-P 2222]"'],
    ['header_flag', 'curl -H "X-Debug: -u guest:example" https://svc.invalid'],
    ['scope', '密码：@scope/tool123'],
    ['scope_numeric', '密码：@abc123/xyz'],
    ['scope_branch', '设计令牌与控件复用 ' + C]
  ],
  'r4-c1': [
    ['password_note', '{"DB_PASSWORD":"请设置至少12位的密码"}'],
    ['password_template', '{"DB_PASSWORD":"{{ 口令 }}"}']
  ],
  'r4-c2': [
    ...[...WRAPPERS, ['bare', '', ''], ['cn', '命令：', '']].flatMap(([key, before, after]) => [
      ['32_' + key, before + 'ssh mongo -p 2222' + after],
      ['32safe_' + key, before + 'ssh server -p 2222' + after],
      ['32d_' + key, before + 'docker run -h mongo -p 27017 mongo' + after]
    ]),
    ['32_ssh_cjk', 'ssh -i "密钥 文件" mongo -p 2222'],
    ['32_ssh4i', 'ssh -4i test.pem mongo -p 2222'],
    ['32_ssh4i_sep', 'ssh -4 -i test.pem mongo -p 2222'],
    ['32_ssh4o', 'ssh -4o ConnectTimeout=25 mongo -p 2222'],
    ['query_long', 'sqlcmd -Q "select 1 as [--password demo2026]"'],
    ['query_long_control', 'sqlcmd -Q "select 1 as [--profile demo2026]"'],
    ['header_long', 'curl -H "X-Debug: --password demo2026 here" https://svc.invalid'],
    ['header_long_control', 'curl -H "X-Debug: --profile demo2026 here" https://svc.invalid'],
    ['profile', 'sqlcmd -Q "select 1 as [--profile alias42]"'],
    ['password', 'sqlcmd -Q "select 1 as [--password alias42]"'],
    ['header', 'curl -H "X-Debug: --password alias42 here" https://svc.invalid']
  ],
  'r3-plan-w1a': [
    ['bypass', 'bypass=' + H],
    ['compass', 'compass=' + H],
    ['public_key_token', 'Culture=neutral, PublicKeyToken=adb9793829ddae60'],
    ['color', "pass: '#009E73'"],
    ['algorithm', '现场令牌 HMAC-SHA256 签名密钥提供器'],
    ['member_value', 'Password = TestAppFactory.TestAdminPassword'],
    ['camel_value', 'password = userPassword'],
    ['separated_value', "SitesPasscode: 'sites:passcode'"],
    ['ternary', "const verdictClass = energy.passed ? 'badge--pass' : 'badge--fail';"],
    ['operators', 'const auditPass = violations === 0 && !hasStall;'],
    ['report_pass_colon', 'Step 1 PASS: https://example.invalid/page loaded'],
    ['choose_key', '请选择密钥 fde-keypair 要绑定的主机'],
    ['without', 'cmd --without-password shop'],
    ['disable', 'cmd --disable-password shop'],
    ['ignore', 'cmd --ignore-password shop'],
    ['ask', 'ansible-playbook --ask-pass site.yml'],
    ['prompt', 'cmd --prompt-password shop'],
    ['attempt_count', '密码输入次数为 12345678'],
    ['key_numeric', '密钥为 20480000'],
    ['alt_key_numeric', '秘钥为 20480000'],
    ['relative_path', '密码：config/deploy'],
    ['pgpass_numeric_db', 'cache:123:42:user:profileData1'],
    ['basic_dotted', 'basic configuration.setup.guide'],
    ['docker_name_port_mapping', 'docker run --name mongo -p 27017:27017 mongo']
  ],
  'r3-c2': [
    ['sudo_user', 'sudo --user mongo ssh server -p 2222'],
    ['docker_short_name', 'docker run -h mongo -p 27017 mongo'],
    ['ssh_host', 'ssh mongo -p 2222'],
    ['password_space_code', 'DB_PASS="getPassword(1, 2)"'],
    ['password_space_placeholder', '密码是 "<enter password>"'],
    ['password_space_prose', 'password="enter a password"'],
    ['xml_other_node', '<add key="DbPassword"/>\n<add value="' + H + '"/>'],
    ['xml_reversed_normal', '<add value="' + H + '" key="LogLevel"/>'],
    ['pgpass_space_fragment', '说明 db:5432:db:svc:' + SPACED],
    ['curl_option_value', 'tool --binary /usr/bin/curl -u id:demo']
  ],
  'r2-sweep-a': [
    ['zh_password_meta', '密码的最小长度已经由管理员改为 12345678'],
    ['zh_note_meta', '密码（有效期）：20261231'],
    ['zh_note_length', '密码（最小长度）：12345678'],
    ['zh_admin_meta', '密码管理中心的注册时间为 20261231'],
    ['pgpass_port', `db:65536:prod:svc:${V}`],
    ['pgpass_zero', `db:0:prod:svc:${V}`],
    ['pgpass_more_fields', `db:5432:prod:svc:extra:${V}`],
    ['pgpass_less_fields', `db:5432:prod:${V}`],
    ['pgpass_comment', `#db:5432:prod:svc:${V}`],
    ['pgpass_redis_key', 'cache:123:user:42:profileData1'],
    ['pgpass_fragment', `配置片段 db:5432:prod:svc:${V} 只是举例`],
    ['url_host_port_query', 'https://cdn.example.invalid:443/q?email=user@example.invalid'],
    ['url_host_port_package', 'https://cdn.example.invalid:443/npm/@org/package@2/dist']
  ],
  // 第 2 轮验收点名的普通命令（t12 task 组 15 条）与 W1R1-23 的 4 条
  'named-normal': [
    ['ssh_p', 'ssh -p 22 user@host'],
    ['mkdir_p', 'mkdir -p dist/a/b'],
    ['select_string_pattern', 'Select-String -Pattern "error" -Path log.txt'],
    ['git_tag_a', 'git tag -a v1 -m "release v1"'],
    ['scp_P', 'scp -P 2222 a.txt host:/tmp'],
    ['npm_i_D', 'npm i -D typescript'],
    ['tar_xzf', 'tar -xzf a.tgz'],
    ['docker_run_p_port', 'docker run -p 8080:80 nginx'],
    ['curl_o', 'curl -o out.txt https://example.invalid/x'],
    ['msbuild_p_configuration', 'msbuild /p:Configuration=Release /t:Build'],
    ['git_commit_password_word', 'git commit -m "fix password check"'],
    ['mysql_p_prompt', 'mysql -u root -p'],
    ['zh_mima_cuowu', '密码错误'],
    ['zh_lingpai_shu', '令牌数'],
    ['zh_qing_shuru_mima', '请输入密码'],
    ['w1r1_23_maxToken', 'maxToken=128000'],
    ['w1r1_23_inputToken', '"inputToken": 1234567'],
    ['w1r1_23_credentials_path', 'GOOGLE_APPLICATION_CREDENTIALS=C:/keys/sa.json'],
    ['w1r1_23_basic_long_word', 'Basic authenticationSchemeHandlerRegistration']
  ],
  // 第 2 轮 W1R2-16 列出的误报样本（含 C-08 补充的两条）
  'r2-w1r2-16': [
    ['psql_no_password', 'psql --no-password mydb'],
    ['pg_dump_no_password', 'pg_dump --no-password shopdb > shop.sql'],
    ['mysql_skip_password', 'mysql --skip-password shop'],
    ['zh_lingpai_count_1', '本轮消耗令牌 350000'],
    ['zh_lingpai_count_2', '输入令牌：128000'],
    ['zh_lingpai_count_3', '上下文令牌为 200000'],
    ['zh_lingpai_count_4', '缓存读令牌 2470000，未缓存 490000'],
    ['basic_prose', 'This is a basic configuration/setup guide for the app'],
    ['bearer_prose', 'It uses the bearer token-refresh-middleware handler'],
    ['basic_dash_prose', 'Some basic building-blocks-of-the-system are listed'],
    ['docker_name_mongo', 'docker run --name mongo -p 27017 mongo'],
    ['docker_name_mysql', 'docker run --name mysql -p 3306 mysql:8']
  ],
  // t12 补充的工具链与日志写法（42 条）
  't12-extra': [
    ['psql', 'psql --no-password mydb'],
    ['pg_dump', 'pg_dump --no-password shopdb > shop.sql'],
    ['mysql_skip', 'mysql --skip-password shop'],
    ['pwd_path', 'PWD=/d/work/TianGong'],
    ['pass_count', '"pass": 705, "fail": 0'],
    ['jest_pass', 'PASS  src/foo.test.ts (5.2 s)'],
    ['tap_pass', '# pass 705'],
    ['pw_reference', 'password: ${DB_PASSWORD}'],
    ['max_tokens', 'max_tokens=4096 cache_read_input_tokens=2470000'],
    ['total_tokens', '"total_tokens": 123456'],
    ['node_max_old_space', 'node --max-old-space-size=4096 build.js'],
    ['gh_with_token', 'gh auth login --with-token < token.txt'],
    ['git_branch_token', 'git checkout -b fix/token-refresh'],
    ['rg_password_pattern', 'rg -n "password\\s*=" src'],
    ['git_commit_token', 'git commit -m "token: rotate"'],
    ['docker_env_reference', 'docker run -e POSTGRES_PASSWORD=$PG_PASS postgres'],
    ['read_host_secure', 'New-ADUser -AccountPassword (Read-Host -AsSecureString)'],
    ['options_password', 'options.Password.RequireDigit = true;'],
    ['csharp_property', 'public string Password { get; set; } = string.Empty;'],
    ['await_token', 'const token = await getToken();'],
    ['zod_password', 'password: z.string().min(8)'],
    ['zh_mima_changdu', '密码长度至少 8 位'],
    ['zh_miyao_changdu', '密钥长度 2048 位'],
    ['zh_lingpaitong', '令牌桶限流 200 次/秒'],
    ['zh_count_1', '本轮消耗令牌 350000'],
    ['zh_count_2', '输入令牌：128000'],
    ['zh_count_3', '上下文令牌为 200000'],
    ['zh_count_4', '缓存读令牌 2470000，未缓存 490000'],
    ['token_signing_key_prose', 'TokenSigningKey 由配置中心下发'],
    ['ssh_keygen_empty', 'ssh-keygen -t ed25519 -N ""'],
    ['curl_u_variables', 'curl -sS -u "$USER:$PASS" https://x.example.invalid'],
    ['redis_ping', 'redis-cli -h 10.0.0.5 ping'],
    ['valkey_keys', 'valkey-cli -h 10.0.0.5 KEYS "user:*"'],
    ['sqlcmd_E', 'sqlcmd -S . -E -Q "select 1"'],
    ['invoke_sqlcmd', 'Invoke-Sqlcmd -ServerInstance . -Query "select 1"'],
    ['docker_login_prompt', 'docker login registry.example.invalid'],
    ['az_group_create', 'az group create -l eastus -n rg-demo'],
    ['netsh_key_clear', 'netsh wlan show profile name=office key=clear'],
    ['git_credential_helper', 'git config --global credential.helper manager'],
    ['secret_key_ref', 'secretKeyRef: { name: db-secret, key: password }'],
    ['bearer_placeholder', 'Authorization: Bearer <token>'],
    ['env_from_file', 'export OPENAI_API_KEY=$(cat ~/.keys/openai)']
  ],
  // 新规则的防误报样本（diff 重放与人工构造的同类写法，均为合成）
  'r2-new-rule-guards': [
    ['statement_semicolon_after_quote', 'sqlcmd -Q "a;b"; echo -P 12345'],
    ['docker_name_eq', 'docker run -d --name=mongo -p 27017 mongo'],
    ['npm_scope_package', '@mysql/xdevapi -p 3306'],
    ['zh_mima_changdu_wei', '密码长度为 12345678'],
    ['zh_mima_youxiaoqi', '密码有效期为 20261231'],
    ['zh_lingpai_shu_wei', '令牌数为 128000'],
    ['zh_miyao_wenjian', '密钥文件：keys/id_rsa'],
    ['zh_miyao_zhiwen', '密钥指纹：`SHA256:Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56Qr78St90Uv1`'],
    ['zh_miyao_dir', '环境密钥：`.vscode/`'],
    ['zh_design_tokens', '设计令牌与控件复用 @acme/ui-tokens'],
    ['zh_lingpai_call', '令牌过期后未调用 `NotifySessionExpired()`'],
    ['zh_mimaxue', '密码学是 abc123'],
    ['quoted_regex_token', 'RawToken = "(a+)+$"'],
    ['quoted_call_password', 'password = "getPassword()"'],
    ['bearer_mock_words', 'Assert.Equal("Bearer sk-test-mock-key", header)'],
    ['url_scoped_package', 'https://cdn.jsdelivr.net/npm/@scope/pkg@1.2.3/file.js'],
    ['url_port_scoped_package', 'https://unpkg.com:443/@scope/pkg@1.0.0/x.js'],
    ['url_vite_fs', 'http://localhost:3000/@fs/C:/x'],
    ['url_query_email', 'https://x.example.invalid/users?email=a@b.com'],
    ['url_placeholder_marker', 'postgres://app:<<SECRET>>@db.example.invalid/x'],
    ['redis_key_colons', 'cache:123:user:42:profileData1'],
    ['colon_ids', 'user:1:session:abc:'],
    ['net_use_delete', 'net use Z: /delete'],
    ['net_user_active', 'net user administrator /active:yes'],
    ['net_user_prompt', 'net user svc * /add'],
    ['net_use_no_password', 'net use Z: \\\\srv\\share /persistent:no'],
    ['schtasks_run', 'schtasks /run /tn job'],
    ['schtasks_rp_prompt', 'schtasks /create /tn job /tr x.exe /RU admin /RP *'],
    ['user_secrets_list', 'dotnet user-secrets list'],
    ['user_secrets_plain_key', 'dotnet user-secrets set "Logging:Level" "Debug"'],
    ['xml_plain_key', '<add key="LogLevel" value="Debug" />'],
    ['xml_reference_value', '<add key="DbPassword" value="${DB_PW}" />'],
    ['xml_template_value', '<input type="hidden" name="csrf_token" value="{{ csrf_token }}">']
  ]
};

function memorySaveRejected(text) {
  const res = validateMemorySaveInput({ type: 'reference', title: '语料样本', body: text });
  return res.ok === false && res.code === 'SECRET_DETECTED';
}

// 方案逐项核对样本内容与分组，防止同名样本换成另一种写法后总数仍通过。
const requiredForms = [
  [37, CREDENTIAL_CORPUS, 'mongo', /^mongo\s+.*-p\s+\S+/],
  [38, NORMAL_CORPUS, 'bypass', /^bypass=\S+/],
  [39, NORMAL_CORPUS, 'compass', /^compass=\S+/],
  [40, NORMAL_CORPUS, 'public_key_token', /PublicKeyToken=\w*[a-f]\w*/],
  [41, NORMAL_CORPUS, 'color', /pass: '#[\da-f]{6}'/i],
  [42, NORMAL_CORPUS, 'algorithm', /令牌 HMAC-SHA256/],
  [43, NORMAL_CORPUS, 'member_value', /Password = \w+\.\w+$/],
  [44, NORMAL_CORPUS, 'camel_value', /password = [a-z]+[A-Z][a-z]+$/],
  [45, NORMAL_CORPUS, 'separated_value', /Passcode: '[a-z]+:[a-z]+'/],
  [46, NORMAL_CORPUS, 'ternary', /\? '[^']+-pass' : /],
  [47, NORMAL_CORPUS, 'operators', /auditPass = .*=== .*&&/],
  [48, NORMAL_CORPUS, 'report_pass_colon', /\bPASS: \S+/],
  [49, NORMAL_CORPUS, 'choose_key', /请选择密钥 \S+/],
  [50, CREDENTIAL_CORPUS, 'pem_lower', /-----begin rsa private key-----\n[a-z0-9]+/],
  [51, CREDENTIAL_CORPUS, 'double_ampersand', /"[^"]+&&[^"]+" .*?-P \S+/],
  [52, CREDENTIAL_CORPUS, 'after_and', /&& sqlcmd -P \S+/],
  [53, CREDENTIAL_CORPUS, 'after_paren', /\(sqlcmd -P \S+\)/],
  [54, NORMAL_CORPUS, 'without', /--without-password \S+/],
  [55, NORMAL_CORPUS, 'disable', /--disable-password \S+/],
  [56, NORMAL_CORPUS, 'ignore', /--ignore-password \S+/],
  [57, NORMAL_CORPUS, 'prompt', /--prompt-password \S+/],
  [58, NORMAL_CORPUS, 'attempt_count', /密码输入次数为 \d+/],
  [59, NORMAL_CORPUS, 'alt_key_numeric', /秘钥为 \d+/],
  [60, CREDENTIAL_CORPUS, 'pgpass_cn', /：\w+:\d+:\w+:\w+:\S+/],
  [61, NORMAL_CORPUS, 'pgpass_numeric_db', /^\w+:\d+:\d+:[a-z]+:\S+/],
  [62, CREDENTIAL_CORPUS, 'basic_positive', /Authorization: Basic [A-Za-z0-9+/=]{16,}/],
  [63, NORMAL_CORPUS, 'basic_dotted', /\bbasic [a-z]+\.[a-z]+\.[a-z]+/i]
];
for (const [id, corpus, name, form] of requiredForms) {
  test('W1R3-' + id + ' 固定语料包含 ' + name, () => {
    assert.ok(Object.values(corpus).flat().some(([key, text]) => key === name && form.test(text)));
  });
}

for (const [id, corpus, name, form] of [
  [12, CREDENTIAL_CORPUS, 'smb_path', /^\/usr\/bin\/smbclient .* -U \w+%\S+/],
  [13, NORMAL_CORPUS, 'query_flag', /^sqlcmd -Q "[^"]*-P \d+[^"]*"$/],
  [14, NORMAL_CORPUS, 'header_flag', /^curl -H "[^"]*-u \w+:\w+" /],
  [15, CREDENTIAL_CORPUS, 'xml_extra', /<add value="[^"]+" \w+="\w+" key="DbPassword"/],
  [16, CREDENTIAL_CORPUS, 'bare_exec', /^exec mysql -uroot -p\S+/],
  [17, NORMAL_CORPUS, 'scope', /^密码：@[\w-]+\/\w+$/]
]) {
  test('W1R4-' + id + ' 固定语料包含 ' + name, () => {
    assert.ok(Object.values(corpus).flat().some(([key, text]) => key === name && form.test(text)));
  });
}

test('SA-13 全文索引按固定语料逐条脱敏，保留路径和正常命令，继续去掉控制符与会话地址', () => {
  const failures = [];
  for (const [name, text, secret] of Object.values(CREDENTIAL_CORPUS).flat()) {
    const result = redactIndexSecrets(text);
    if (result.includes(secret) || !result.includes('[secret]')) failures.push(name);
  }
  for (const [name, text] of Object.values(NORMAL_CORPUS).flat()) {
    if (redactIndexSecrets(text) !== text) failures.push(name);
  }
  assert.deepEqual(failures, []);
  const uri = 'conversation:/' + '/98765432-1234';
  assert.equal(redactIndexSecrets(`C:/Users/demo/src/\u202E\u0001 ${uri} sqlcmd -P ${V}`, '*'), 'C:/Users/demo/src/ * sqlcmd -P *');
  assert.equal(redactIndexSecrets(`sql\u0002cmd -P ${V}`), 'sqlcmd -P [secret]');
  assert.equal(redactIndexSecrets(`prefix\u0002${GH}`), 'prefix[secret]');
  assert.equal(redactIndexSecrets(`${GH.slice(0, 26)}\u0001${GH.slice(26)}`), '[secret]');
  assert.equal(redactIndexSecrets(JSON.stringify({ DB_PASSWORD: V + '\\123', keep: '说明' })), '{"DB_PASSWORD":"[secret]","keep":"说明"}');
  assert.equal(redactIndexSecrets(uri, '$&'), '$&');
});

test('SA-21 中文长说明和括注只替换口令，属性说明不改写', () => {
  for (const prefix of ['密码已经被管理员改为 ', '密码（由系统管理员于本次部署后统一完成更换）：', '密码(本次发布后生效)：']) {
    assert.equal(redactCredentials(prefix + V).text, prefix + '[已脱敏:口令]');
  }
  assert.deepEqual(findCredentials('密码（有效期）：20261231'), []);
});

test('SA-22 同一口令里的 @ 和 / 不提前定界，真实主机、端口、路径、包名和查询参数完整保留', () => {
  for (const pwd of [`${H}@part/${V}`, `${H}/part@mid/${V}`, `P@ss/word${V}`, `${H}@part/${V}@more/${D}`]) {
    for (const tail of ['db:5432/prod', '[::1]:5432/prod', 'example.invalid/npm/@org/pkg@1.0', 'db/prod?email=app@site.invalid']) {
      const prefix = 'postgres://app:';
      const result = redactCredentials(`${prefix}${pwd}@${tail}`);
      assert.equal(result.text, `${prefix}[已脱敏:连接串]@${tail}`);
      assert.equal(redactCredentials(result.text).count, 0);
    }
  }
  for (const tail of ['db.example.invalid/users/user@example.invalid', 'db.example.invalid/npm/pkg@1.0.0', 'db:5432/@org/pkg']) {
    assert.equal(redactCredentials(`https://app:${V}@${tail}`).text, `https://app:[已脱敏:连接串]@${tail}`);
  }
  assert.equal(redactCredentials('postgres://app:P@ss/@db').text, 'postgres://app:[已脱敏:连接串]@db');
});

test('SA-23 单标签 .pgpass 按五字段识别，转义的冒号与反斜杠不分列', () => {
  const prefix = 'db-primary:5432:shop\\:east:user\\\\foo:';
  const result = redactCredentials(`注释\r\n${prefix}${V}\\:${H}\r\n数据库`);
  assert.equal(result.text, `注释\r\n${prefix}[已脱敏:口令]\r\n数据库`);
  assert.equal(redactCredentials(result.text).count, 0);
});

test('SA-24 孤立短参数仅在触发器里识别，端口、路径、其他命令和普通参数可正常匹配', () => {
  const cases = [
    [`-P ${V}`, '-P [已脱敏:口令]'], [`-a ${D}`, '-a [已脱敏:口令]'],
    [`-p '${V}'`, "-p '[已脱敏:口令]'"], [`-P="${H}"`, '-P="[已脱敏:口令]"'],
    [`-P${V}`, '-P[已脱敏:口令]'], [`-a ${H} *`, '-a [已脱敏:口令] *']
  ];
  const ordinary = ['-P 443', '-P 5432', '-p 8080', '-P 65535', '-p 8080:8080', '-a 100', '-a --all',
    '-P', '-p', '-a', '-p src/build/', '-p ./docs', '-a release', '-p ${DB_PASSWORD}', 'scp -P 2222', 'git add -a README.md'];
  for (const field of ['commands', 'keywords', 'paths']) {
    for (const [value, expected] of cases) {
      assert.deepEqual(findCredentials(value), [], '普通文本不改变口径');
      assert.deepEqual(redactTriggerValuesInContext({}, [value]), [expected]);
      const triggers = { [field]: [value] };
      assert.equal(validateMemorySaveInput({ type: 'lesson', title: '验证', body: '正文', triggers }).code, 'SECRET_DETECTED');
      assert.equal(validateMemoryPatch({ reason: '补充触发器', triggers }).code, 'SECRET_DETECTED');
    }
    for (const value of ordinary) {
      const triggers = { [field]: [value] };
      assert.equal(validateMemorySaveInput({ type: 'lesson', title: '验证', body: '正文', triggers }).ok, true, value);
      assert.equal(validateMemoryPatch({ reason: '补充触发器', triggers }).ok, true, value);
    }
  }
  assert.deepEqual(redactTriggerValuesInContext({}, ordinary), ordinary);
});

test('回归语料·凭据组：每条都识别，脱敏后不含取值原文，memory_save 校验拒收（按来源分组）', () => {
  const failures = [];
  let total = 0;
  for (const [group, cases] of Object.entries(CREDENTIAL_CORPUS)) {
    for (const [name, text, secret] of cases) {
      total += 1;
      const found = findCredentials(text);
      const red = redactCredentials(text);
      const deep = redactCredentialsDeep({ text });
      if (found.length === 0) failures.push(`${group}/${name}：未识别`);
      if (red.count < 1 || red.text.includes(secret)) failures.push(`${group}/${name}：脱敏后残留取值`);
      if (JSON.stringify(deep.value).includes(secret)) failures.push(`${group}/${name}：深度脱敏后残留取值`);
      if (!memorySaveRejected(text)) failures.push(`${group}/${name}：memory_save 未拒收`);
      if (!memorySaveRejected('写法：' + text)) failures.push(`${group}/${name}：带标签的保存未拒收`);
      if (validateMemoryPatch({ reason: '语料复核', body: text }).code !== 'SECRET_DETECTED') failures.push(`${group}/${name}：修订未拒收`);
    }
  }
  assert.deepEqual(failures, []);
  assert.equal(total, Object.values(CREDENTIAL_CORPUS).reduce((n, list) => n + list.length, 0));
});

test('回归语料·正常组：每条都不改写、不拒收（规则、深度脱敏、memory_save 校验）', () => {
  const failures = [];
  for (const [group, cases] of Object.entries(NORMAL_CORPUS)) {
    for (const [name, text] of cases) {
      const found = findCredentials(text);
      if (found.length > 0) failures.push(`${group}/${name}：误报 ${found.map((f) => f.id).join(',')}`);
      if (redactCredentials(text).text !== text) failures.push(`${group}/${name}：被改写`);
      if (redactCredentialsDeep({ text }).value.text !== text) failures.push(`${group}/${name}：深度脱敏改写`);
      if (!validateMemorySaveInput({ type: 'reference', title: '语料样本', body: text }).ok) failures.push(`${group}/${name}：memory_save 拒收`);
      if (memorySaveRejected('写法：' + text)) failures.push(`${group}/${name}：带标签的保存误拒收`);
      if (!validateMemoryPatch({ reason: '语料复核', body: text }).ok) failures.push(`${group}/${name}：修订拒收`);
    }
  }
  assert.deepEqual(failures, []);
});

// =============================================================================
// 逐条缺陷的精确断言
// =============================================================================

test('W1R2-05 语句切分跳过引号里的分隔符：-Q 里的 ;、-H 里的 ;、-i 里的 |、明文字面量里的 | 不截断语句；引号外的 ; 照常切分', () => {
  assert.equal(
    redactCredentials(`sqlcmd -S . -Q "SET NOCOUNT ON; SELECT 1" -U sa -P ${V}`).text,
    'sqlcmd -S . -Q "SET NOCOUNT ON; SELECT 1" -U sa -P [已脱敏:口令]',
    '查询语句原样保留，只替换口令'
  );
  assert.equal(
    redactCredentials(`curl -H "Cookie: a=1; b=2" -u admin:${V} https://api.example.invalid`).text,
    'curl -H "Cookie: a=1; b=2" -u admin:[已脱敏:口令] https://api.example.invalid'
  );
  assert.equal(redactCredentials(`ConvertTo-SecureString "a|${V}" -AsPlainText`).text, 'ConvertTo-SecureString "[已脱敏:口令]" -AsPlainText');
  // 引号外的分隔符之后是另一条命令：echo 的 -P 不算 sqlcmd 的口令
  assert.deepEqual(findCredentials('sqlcmd -Q "a;b"; echo -P 12345'), []);
  // 不成对的引号按普通字符处理，换行照常切分
  assert.deepEqual(findCredentials('sqlcmd -Q "unclosed\necho -P 12345'), []);
});

test('W1R2-06 中文标签变体：说明、括注、一层引号、全角空格、斜杠取值与「账号/密码」取斜杠后段，只替换取值本体', () => {
  const cases = [
    [`数据库密码改为 ${V}`, '数据库密码改为 [已脱敏:口令]'],
    [`口令设置为${V}`, '口令设置为[已脱敏:口令]'],
    [`密码换成了 ${V}`, '密码换成了 [已脱敏:口令]'],
    [`密码（测试库）：${V}`, '密码（测试库）：[已脱敏:口令]'],
    [`密码是 "${V}"`, '密码是 "[已脱敏:口令]"'],
    [`密码：“${V}”`, '密码：“[已脱敏:口令]”'],
    [`密码：\`${V}\``, '密码：`[已脱敏:口令]`'],
    [`口令为 '${V}'`, "口令为 '[已脱敏:口令]'"],
    [`账号/密码：sa/${V}`, '账号/密码：sa/[已脱敏:口令]'],
    ['密码：Ab12/Cd34Ef', '密码：[已脱敏:口令]'],
    [`密码：　${V}`, '密码：　[已脱敏:口令]']
  ];
  for (const [text, expected] of cases) assert.equal(redactCredentials(text).text, expected, text);
});

test('W1R2-07 带凭据 URL 的口令含 @ 与 /：在最后一个跟着主机名的 @ 处定界，只替换口令', () => {
  assert.equal(redactCredentials('mysql://root:P@ssw0rd2024@localhost:3306/shop').text, 'mysql://root:[已脱敏:连接串]@localhost:3306/shop');
  assert.equal(redactCredentials('postgres://app:Ab12/Cd34Ef@db.example.invalid/x').text, 'postgres://app:[已脱敏:连接串]@db.example.invalid/x');
  assert.equal(redactCredentials(`postgres://app:Pa@ss${D}@db.example.invalid/x`).text, 'postgres://app:[已脱敏:连接串]@db.example.invalid/x');
  // 逗号分隔的多个连接串各自定界
  assert.equal(
    redactCredentials(`redis://:${H}@h1:6379,redis://:${V}@h2:6379`).text,
    'redis://:[已脱敏:连接串]@h1:6379,redis://:[已脱敏:连接串]@h2:6379'
  );
  // 路径里的 @（包名、邮箱）不当作口令分隔
  assert.deepEqual(findCredentials('https://unpkg.com:443/@scope/pkg@1.0.0/x.js'), []);
});

test('W1R2-16 误报收窄：no- / skip- 开关、令牌与密钥后的纯数字、英文说明里的 basic / bearer、长选项取值里的命令名', () => {
  assert.deepEqual(findCredentials('psql --no-password mydb'), []);
  assert.deepEqual(findCredentials('mysql --skip-password shop'), []);
  assert.deepEqual(findCredentials('ansible-playbook --ask-pass site.yml'), []);
  assert.deepEqual(findCredentials('输入令牌：128000'), []);
  assert.deepEqual(findCredentials('密钥为 20480000'), []);
  // 「密码、口令」后的纯数字仍算口令
  assert.equal(redactCredentials('口令 7166766').text, '口令 [已脱敏:口令]');
  assert.equal(redactCredentials('密码：7166766').text, '密码：[已脱敏:口令]');
  assert.deepEqual(findCredentials('It uses the bearer token-refresh-middleware handler'), []);
  // 形似令牌的 Bearer 取值仍识别
  assert.equal(redactCredentials('Authorization: Bearer A1b2C3d4E5f6G7h8J9k0').text, 'Authorization: Bearer [已脱敏:令牌]');
  assert.deepEqual(findCredentials('docker run --name mongo -p 27017 mongo'), []);
  // 命令处在命令位置（语句开头、sudo / exec / 容器名之后）时照常识别
  assert.ok(findCredentials(`docker exec -it mongo mongosh -u admin -p ${H}`).length > 0);
});

test('W1R2-18 其余常见写法：AccountKey、XML 属性对、dotnet user-secrets、schtasks /RP、net user、net use、带引号的括号取值、三次转义 JSON', () => {
  assert.equal(redactCredentials(`<add key="DbPassword" value="${V}" />`).text, '<add key="DbPassword" value="[已脱敏:口令]" />');
  assert.equal(redactCredentials(`AccountName=acc;AccountKey=${B64};EndpointSuffix=x`).text, 'AccountName=acc;AccountKey=[已脱敏:口令];EndpointSuffix=x');
  assert.equal(redactCredentials(`dotnet user-secrets set "Db:Password" "${V}"`).text, 'dotnet user-secrets set "Db:Password" "[已脱敏:口令]"');
  assert.equal(redactCredentials(`schtasks /create /tn job /RU admin /RP ${V}`).text, 'schtasks /create /tn job /RU admin /RP [已脱敏:口令]');
  assert.equal(redactCredentials(`net user svc ${V} /add`).text, 'net user svc [已脱敏:口令] /add');
  assert.equal(redactCredentials(`net use \\\\srv\\share /user:admin ${V}`).text, 'net use \\\\srv\\share /user:admin [已脱敏:口令]');
  assert.equal(redactCredentials('DB_PASS="Db6(pass)Kk"').text, 'DB_PASS="[已脱敏:口令]"');
  assert.equal(redactCredentials(`{\\\\\\"password\\\\\\":\\\\\\"${V}\\\\\\"}`).text, '{\\\\\\"password\\\\\\":\\\\\\"[已脱敏:口令]\\\\\\"}');
  // 结构化载荷里键名承载的口令同样认带括号的取值（与文本里「"键": "值"」口径一致）
  assert.equal(redactCredentialsDeep({ env: { DB_PASS: 'Db6(pass)Kk' } }).value.env.DB_PASS, '[已脱敏:口令]');
});

test('W1R2-19 病态长输入逐条规则线性耗时：a= 与 a:// 重复 5 万字符，以及各规则的病态输入（每条规则每种输入不超过 100ms）', () => {
  const inputs = {
    assign_eq: 'a='.repeat(25000),
    many_schemes: 'a://'.repeat(12500),
    // 文本里带凭据键名的字母串时整条赋值规则照常逐键扫描：取值上限保证线性
    assign_eq_with_key_hint: 'token ' + 'a='.repeat(25000),
    many_schemes_with_key_hint: 'key ' + 'a://'.repeat(12500),
    scheme_at: 'x://u:' + 'p@'.repeat(25000),
    assign_colon: 'a:'.repeat(25000),
    password_eq: 'password='.repeat(5600),
    slash_flags: '/p:'.repeat(16700),
    escaped_json: '{\\\\\\"password\\\\\\":'.repeat(2500),
    mima: '密码'.repeat(25000),
    mima_desc_quote: '密码改为“'.repeat(10000),
    account_slash: '账号/密码：a/'.repeat(5500),
    quotes_in_command: 'sqlcmd -Q "' + 'a" "'.repeat(12500),
    escaped_quotes: 'sqlcmd -Q \\"' + 'a;\\"'.repeat(12500),
    unclosed_quote_lines: 'sqlcmd -P "x\n'.repeat(3800),
    long_token_before_command: 'x'.repeat(50000) + 'mysql -pSecret123',
    name_option_repeat: 'docker run --name mongo '.repeat(2000),
    net_use_repeat: 'net use \\\\s\\x '.repeat(3500),
    dotnet_args: 'dotnet user-secrets set ' + 'a '.repeat(25000),
    xml_pairs: 'key="password" value="Ab12cd34" '.repeat(1500),
    xml_unclosed: '<add value="a > b" '.repeat(3000) + 'key="DbPassword"',
    xml_whitespace: '<add ' + ' '.repeat(50000) + 'value="x">',
    command_host: 'ssh -i key mongo -p 2222; '.repeat(2000),
    command_combined: 'ssh -4i "密钥 文件" mongo -p 2222; '.repeat(1600),
    command_escaped: 'user@host:~/env $ ssh -4i my\\ key mongo -p 2222; '.repeat(1050),
    command_log: '[INFO] sudo -n mysql -pAb12c; '.repeat(1700),
    header_long_flags: 'curl -H "X-Info: --password demo2026" '.repeat(1400),
    header_grouped: 'curl -fsSH "X-Info: --password demo2026"; '.repeat(1250),
    quoted_padding: 'DB_PASS="kLtQwpXu9== q7BxN2zT9y" '.repeat(1550),
    quoted_mixed: 'password="Ab12c\\xyz" '.repeat(2500),
    quote_escape_run: 'DB_PASS="' + '\\'.repeat(50000) + '"',
    pgpass_spaced: 'db:5432:shop:svc:Ab12c De34f.com\n'.repeat(1600),
    pgpass_bracket: 'db:5432:shop:svc:Ab12c De34f.com[2]\n'.repeat(1450),
    command_paths: 'echo /usr/bin/curl '.repeat(2600),
    pgpass_spaces: 'db:5432:d:u:' + ' '.repeat(50000),
    pgpass_many: 'db:5432:d:u:a '.repeat(3600),
    pgpass_dots: 'a.'.repeat(25000) + ':5432:d:u:Secret123',
    pgpass_escapes: 'db:5432:' + '\\:'.repeat(25000) + ':u:Secret123',
    pgpass_slashes: 'db:5432:' + '\\'.repeat(50000),
    zh_long_notes: '密码（'.repeat(18000),
    url_many_hosts: 'x://u:' + 'a@db/'.repeat(10000),
    securestring_pipes: "'a;b' | ConvertTo-SecureString -AsPlainText ".repeat(1100),
    bearer_words: 'Bearer ' + 'abc-'.repeat(12500)
  };
  const slow = [];
  for (const [name, text] of Object.entries(inputs)) {
    for (const rule of CREDENTIAL_RULES) {
      let best = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const t0 = performance.now();
        rule.find(text);
        best = Math.min(best, performance.now() - t0);
      }
      if (best >= 100) slow.push(`${name}/${rule.id} ${best.toFixed(1)}ms`);
    }
  }
  assert.deepEqual(slow, []);
  for (const text of [inputs.assign_eq, inputs.many_schemes, inputs.assign_eq_with_key_hint, inputs.many_schemes_with_key_hint]) {
    const t0 = performance.now();
    redactCredentials(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 100, `整套规则 ${text.slice(0, 8)}… 耗时 ${ms.toFixed(1)}ms`);
  }
});
