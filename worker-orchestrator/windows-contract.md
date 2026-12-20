# Windows Phase B · hợp đồng v1 (A0)

Chuẩn chung Wave 1–8 tại Linux `416baa3`. Tên phân biệt hoa thường. Các interface Windows dưới đây là đặc tả triển khai. Thay đổi không tương thích phải tăng protocol và cập nhật cả hai đầu cùng fixture A3.

## Gốc và khởi động

| Ký hiệu | Đường dẫn và quyền sở hữu |
|---|---|
| H, L | `%USERPROFILE%`, `%LOCALAPPDATA%` đối chiếu Known Folders cùng SID của host |
| B | `L\AgentBridge` chứa shim ổn định `launch.py`, `current.json`, `receipts\<digest>.json`, `install.lock`, `journal.json` |
| V | `B\versions\<digest>\` bất biến, chứa manifest, module Python, `worker-orchestrator.md` và nếu đóng kèm thì `runtime\python.exe` |
| S | `B\state\` chứa `projects\<project>\runs\<uuid>\attempts\<seq>`, sessions theo project, cache, cooldown, slots, locks và `priority.json` |
| C | `H\.config\agent-bridge\` chứa `pools.d\<id>.json`, `pools.d\.settings-<id>.json` và parked `rule.disabled.md` |
| Active | `H\.gemini\config\rules\worker-orchestrator.md` |
| Profile | `H\.codex` = codex1/acc1, `H\.codex-accN` = codexN/accN, `H\.cline\data` và `H\.cline-<suffix>\data` theo bin/bridge_pools.py discover_native. Báo trùng ID, không trộn profile. |

Dùng chung resolver host/CLI/rule. Nếu `H\.local\state\agent-bridge\priority.json` hợp lệ đã có, dùng tại chỗ. Nếu cả hai khác byte, trả CONFLICT và khóa ghi. Không nhập WSL. Chỉ ghi cấu hình vào pools.d, priority và hai vị trí rule. Tách state, mã cài và vault khỏi cấu hình.

- Node ≥22 ESM. Mặc định build x64. Kiểm native machine bằng IsWow64Process2, dự phòng GetNativeSystemInfo, đối chiếu PE, manifest và Python. Chỉ dùng payload đúng arch đã phát hành. Không xác định được hoặc không khớp → UNSUPPORTED. Chưa xác nhận arch win-uv.
- Bản Windows offline bắt buộc Python embeddable ≥3.11 stdlib từ cache ghim bản, URL python.org, SHA-256 và license. Thiếu thì fail build Windows, giữ build Linux. Kiểm `._pth` chỉ cho stdlib riêng, tắt site, thử ssl, sqlite3, ctypes, msvcrt, encodings. Khi có runtime phải dùng bản đã xác minh, lỗi integrity thì dừng.
- Chỉ gói khai báo runtime null mới dò Python có sẵn qua đăng ký PEP 514 rồi PATH tin cậy. Loại Store alias, wrapper và cwd. Probe python.exe tuyệt đối cùng arch, phiên bản, import và isolation như trên. Thiếu → PYTHON_MISSING, hướng dẫn cài từ [Python cho Windows](https://www.python.org/downloads/windows/) rồi thử lại. Không tự tải, pip, admin hay sửa PATH.
- PowerShell dùng `& $python -I -B -X utf8 "$env:LOCALAPPDATA\AgentBridge\launch.py" worker-bridge --status`. Host giải quyết python và shim từ cùng pointer đã kiểm. Shim chốt V một lần, thêm duy nhất V cho import ứng dụng dưới -I, giữ version suốt cây. Trước cài dùng launch.py từ staging đã kiểm. Không phụ thuộc shell, WSL, .cmd hay .ps1. Thiếu CLI/Git/login chỉ tắt tính năng liên quan.

## Payload và giao dịch

`resources/worker-orchestrator/windows/manifest.json` UTF-8 không BOM, `{schema:1,protocol:1,version:string,arch:"x64"|"arm64",runtime:null|{version,url,sha256,license},files:[{path,size,sha256}]}`. license là đường dẫn tương đối. files sắp theo path UTF-8 dùng /, gồm đúng 22 module bên dưới, mẫu rule và toàn bộ runtime nếu có, trừ manifest. size tính byte. Digest = SHA-256 byte manifest, mọi hash là 64 hex thường. Ghim digest vào host trước esbuild từ gói tin cậy. Kiểm allowlist, thiếu/thừa/trùng, traversal, ADS, UNC, device, alias hoa thường, chấm/khoảng trắng cuối, size và hash trước chạy và sau copy.

`current.json = {schema:1,digest}`. Receipt `{schema:1,version,protocol:1,digest,previous:string|null,files:[{path,sha256}],ruleHash:string|null}` dùng path tương đối B cho file sở hữu kể cả shim và manifest. Không ghi đè shim lạ. Khóa install liên cửa sổ, journal từng bước, staging cùng volume, tự thử --status và --capabilities offline ở home tạm, ghi receipt, thay pointer nguyên tử, thử lại qua shim. Cuối cùng tạo active độc quyền nếu thiếu cả hai. Giữ disabled và tùy chỉnh, hai bản báo conflict. Cùng digest hợp lệ là no-op. Lỗi hoặc crash phục hồi pointer trước đã kiểm, chỉ thu hồi rule vừa tạo còn đúng hash. Gỡ/dọn theo receipt đã kiểm, giữ version đang chạy, profile, state, vault, rule người dùng. Sync chỉ bản sao file payload trong manifest đã xác minh qua cùng giao dịch.

## RPC v1 · windows/rpc.py ↔ src/worker-client.mjs

`requestWorker(action,args={}, {timeoutMs=60000,signal}={}) → Promise<data>` (export ESM). Mỗi lần spawn `launch.py rpc`, một object JSON UTF-8 một dòng LF mỗi chiều stdin/stdout, tối đa 8 MiB mỗi chiều kể cả LF, args registry ≤65536 byte. Không chờ EOF để xử lý. Host giữ stdin mở đến khi nhận phản hồi, EOF sớm hoặc AbortSignal hủy cây. Chặn JSON trùng khóa, NaN, field lạ, sai kiểu, dư frame. stderr lọc, tối đa 64 KiB, không traceback hay nội dung yêu cầu.

```json
{"id":"r1","version":1,"action":"rule.read","args":{},"timeoutMs":60000}
{"id":"r1","ok":true,"data":{"state":"missing","revision":"4f6a0e21dfe73e61c9dd038ab6ffbfc0ba59c9fef5831f19d06bbe8c457deccf","text":null},"error":null}
{"id":"r1","ok":false,"data":null,"error":{"code":"CONFLICT","message":"Dữ liệu đã thay đổi."}}
```

Hai dạng đáp ứng loại trừ nhau, revision trên tính cho hai file thiếu. id ASCII `[A-Za-z0-9_-]{1,64}` echo chính xác, null chỉ khi không đọc được id. version nguyên 1, timeoutMs nguyên 1..600000. Host tính hạn từ trước spawn, truyền ngân sách còn lại và tự chặn quá hạn. Reject Error có .code khi ok=false, sai id/schema hoặc process lỗi. Mã đóng gồm INVALID_REQUEST, VERSION, UNKNOWN_ACTION, TOO_LARGE, PROTOCOL, UNSUPPORTED, PYTHON_MISSING, INTEGRITY, ACCESS_DENIED, UNSAFE_PATH, NOT_FOUND, CONFLICT, BUSY, CREDENTIAL_MISSING, ORIGIN_MISMATCH, UNAVAILABLE, TIMEOUT, CANCELLED, INTERNAL. Chỉ trả message an toàn. Không retry mutation mù.

Mỗi tên dưới đây là một action duy nhất. Ngoặc là trường bắt buộc của args object, () là {}. id trong args là ID thẻ/pool, revision là hash hiện hành, enabled/create là boolean, order là string[]. Không nhận path, lệnh, secret hay quyền từ webview.

| Action(args) | data |
|---|---|
| rule.read(), rule.save(revision,text), rule.enable(revision,enabled) | Rule |
| pools.snapshot(), pools.save(revision,pool,create), pools.delete(revision,id), pools.restore(revision,id), pools.configureCline(revision,pool,origin) | Snapshot mới |
| pools.validate(pool) | true |
| priority.read(), priority.save(revision,order) | Snapshot |
| credentials.apiOrigin(pool), credentials.clineOrigin(pool) | string HTTPS chuẩn hóa hoặc null |
| credentials.status(revision,id,origin) | {source:"wincred",present:boolean} |
| credentials.balance(revision,id,origin) | {state,asOf,isAvailable,balances} và trường tùy trạng thái theo bin/bridge_pools.py read_account_balance |
| bridge.status() | Status |
| bridge.capabilities() | bảng JSON theo bin/bridge_pools.py load_capabilities |
| setup.status(), setup.dryRun(), setup.install(), setup.repair(), setup.uninstall(), setup.sync() | status trả Status, còn lại trả InstallResult |

- Rule = `{state:"enabled"|"disabled"|"missing"|"conflict",revision,text:string|null}`, null khi thiếu hoặc có cả hai. SHA-256(state UTF-8 nối active rồi parked), mỗi bên thiếu là byte `-`, có là uint64 BE độ dài nối byte gốc. UTF-8 strict ≤1 MiB, save từ chối bytes.strip() rỗng, ghi đúng bên hoặc tạo active khi thiếu. Toggle thiếu → NOT_FOUND, cùng trạng thái no-op, rename cùng volume không thay đích, giữ BOM/CRLF. Cả hai hoặc stale → CONFLICT, đọc lại và giữ editor bẩn. Map readRule/saveRule/setRuleEnabled theo thứ tự bảng.
- Pool v1 đúng khóa `{version:1,id,name,engine,provider,model,base_url,key_env,max_parallel,enabled}` theo validate_pool Linux, max_parallel 1..64. Snapshot = `{version:1,revision,order,rows,hidden,diagnostics,canWrite}` đúng src/pools.mjs:250–268, gồm metricKind và key_env chỉ là tên. Hash theo _read_snapshot Linux, recheck dưới lock trước mọi mutation. priority.json ghi `{version:2,order,hidden}`, order gửi lên là hoán vị đủ ID hiện, giữ vị trí ẩn. Delete native ẩn, restore hiện lại, delete custom xóa đúng pool. configureCline chỉ ghi .settings trong pools.d, thiếu kênh bí mật riêng đã kiểm → UNSUPPORTED.
- Host dùng SecretStorage riêng. CLI chỉ tạo mới qua `launch.py credentials add <id>` với terminal nhập ẩn và xác nhận origin, không RPC ghi/đọc khóa. WinCred theo SID + id + origin (HTTPS host chuẩn, bỏ :443, giữ port khác), kiểm lại revision và origin trước dùng, cache tách theo nguồn và origin. Balance WinCred cần chọn rõ. Không sao chép giữa kho, không xuất secret ra JSON, argv, env, temp, test, log hay ảnh. Cấm redirect mang xác thực.
- Status = `{installed:boolean,state,reason:string|null}`, state ∈ unsupported/absent/installing/ready/damaged/conflict. Chỉ ready sau receipt, digest, protocol và self-test. InstallResult = `{exitCode:int|null,reason:string|null,summary:null|{installed:int,skipped:int,backedUp:int},status:Status}`. Host giữ createBridgeInstaller → bridgeStatus/installBridge, busy/cancelled trước chạy có exitCode null. Chỉ host tin cậy xác nhận setup, không chuyển tiếp RPC tùy ý.
- canInstall theo hỗ trợ, canOrchestrate theo ready, canWrite theo snapshot và ACL, rule theo quyền riêng. Giữ quota/login Phase A khi lỗi. Sau cài phát status, snapshot tăng sequence, đọc rule rồi cập nhật switch. Bỏ phản hồi cũ, giữ CSP nonce, requestId/ACK, revision/conflict và focus.

## API Python trong windows/

Chữ ký đồng bộ, tham số theo vị trí, không có tham số ngầm. P = pathlib.Path tuyệt đối, J = dict JSON, D = float deadline time.monotonic(), CM[T] = context manager, ? = nullable. r là Roots, d là D, argv là list[str], a là J, rev/id/origin là str. rpc.dispatch ánh xạ WinFsError/OSError, LockTimeoutError và lỗi nghiệp vụ sang error.code/message. timeout_s lấy từ ngân sách còn lại. main trả int, không exit khi import.

```text
winfs.py        ensure_private_dir(path:P)->None, read_bytes_safe(path:P,max_bytes=16777216)->bytes
                atomic_write_bytes(path:P,data:bytes,create_new=False)->None, move(src:P,dst:P,d)->None
locks.py        FileLock(lock_path:P,timeout_s=10.0)->CM[FileLock], lock_order_guard(kind:str)->CM[None]
process.py      run_managed(argv,*,cwd=None,env=None,stdin_bytes=None,timeout_s=60.0,max_stdout=4194304,max_stderr=1048576)->ProcessResult
                ProcessResult(returncode:int?,stdout:bytes,stderr:bytes,timed_out:bool,truncated_stdout:bool,truncated_stderr:bool,duration_s:float)
                get_process_creation_time(pid:int)->int?, safe_env(base=None,extra=None)->dict[str,str]
discovery.py    resolve(name:str,arch:str)->list[str]?
paths.py        roots(home:P?=None,local:P?=None)->Roots(home:P,base:P,state:P,config:P,priority:P,active:P,parked:P)
                project(r,cwd:P)->P
bridge_state.py start_run(r,cwd:P,engine:str,d)->P, new_attempt(run:P,seq:int,account:str,cwd:P,d)->P
                check_resume(r,cwd:P,engine:str,session:str,d)->str, bind_session(run:P,session:str,account:str,d)->None
                finish(attempt:P,result:J,retry:bool,d)->None, recover(r,d)->None, view(r,cwd:P,kind:str)->str
lease.py        Identity(pid:int,created:int,boot:str), alive(owner:Identity)->bool
                Lease(pool:str,slot:int,nonce:str,owner:Identity), valid(r,lease:Lease,d)->bool
                register(r,lease:Lease,child:Identity,d)->None, release(r,lease:Lease,d)->None
bridge_slots.py acquire(r,ranked:list[J],d)->CM[Lease], status_rows(r,d)->list[J]
                cooldown(r,id,seconds:int,d)->None, reset(r,id:str?,d)->None
bridge_pools.py validate_pool(pool:J,id)->J, load_snapshot(r,d)->J, public_snapshot(snapshot:J)->Snapshot
                load_capabilities(r,d)->J, api_credential_origin(pool:J)->str?
registry.py     request(r,action:str,a,d)->Snapshot|bool
credentials.py  request(r,action:str,a,d)->J|str?, open_secret(r,id,origin,d)->CM[bytes], add(r,id,d)->None
api_bridge.py   execute(ctx:Context)->Result, balance(r,id,rev,origin,d)->J, main(argv)->int
rule.py         read(r,d)->Rule, save(r,rev,text:str,d)->Rule, enable(r,rev,enabled:bool,d)->Rule
codex_bridge.py execute(ctx:Context)->Result, login(r,account:str,d)->int, main(argv)->int
cline_bridge.py execute(ctx:Context)->Result, main(argv)->int
rpc.py          dispatch(r,request:J,d)->J, main(argv)->int
worker_bridge.py status(r,d)->Status, dispatch(r,options:J,prompt:bytes,d)->Result, main(argv)->int
routing.py      candidates(snapshot:J,capabilities:J,options:J)->list[J], retry(result:Result)->bool
                Context(roots:Roots,options:J,prompt:bytes,pool:J,lease:Lease,attempt:P,deadline:D)
launch.py       main(argv)->int
setup.py        request(r,action:str,a,d)->Status|InstallResult, main(argv)->int
receipt.py      verify(base:P,digest:str,d)->J, publish(base:P,receipt:J,d)->None, rollback(base:P,d)->None
sync.py         stage(source:P,base:P,manifest:J,d)->P
```

argv loại tên chương trình, launch nhận cmd đầu tiên. request nhận tên đầy đủ, rpc.dispatch trả envelope. registry xử lý pools/priority, credentials chuyển balance sang api_bridge. snapshot nội bộ theo load_snapshot Linux, ranked là các row có id và pool, options dùng tên cờ bỏ -- đổi - thành _, timeout giây. Result là J gồm status, exit_code, cli_rc, reason, engine, account, run_cwd, effects, safe_retry, log theo finish Linux. Ghi `BRIDGE_RUN=<run>` trên stderr, lưu state.md/run.log/result.json/session.json/usage.json, session SQLite theo profile, project hash theo final path chuẩn hóa case và dấu phân cách. Không ghi prompt.

- Giữ handle các ancestor suốt thao tác, kiểm SID/owner/DACL (user, SYSTEM, admin tin cậy), file ID, final path, volume, hardlink. Từ chối reparse/junction hoặc không chứng minh an toàn. Temp độc quyền cùng thư mục, flush/fsync/close, replace khi update, rename không đè khi tạo. Retry sharing violation hữu hạn, kiểm lại revision, dọn temp và journal nhiều file.
- Lock file .lock ổn định ≥1 byte, seek(0), msvcrt.LK_NBLCK một byte, unlock finally. Thứ tự install → registry → rule → scheduler → project. Reader dùng cùng khóa, không khóa lồng lại hay giữ khóa dữ liệu khi chờ mạng/CLI. Lease theo capacity, nonce, PID + creation time + boot, chỉ thu hồi stale đã xác minh, release finally.
- argv mảng, shell=false, exe tuyệt đối hoặc node.exe + JS đã kiểm, env allowlist có SystemRoot, TEMP riêng. Job Object KILL_ON_JOB_CLOSE không kế thừa, suspended → assign → resume, lỗi assign hủy trước chạy. Đọc đồng thời hai pipe UTF-8, giới hạn theo run_managed, nâng stdout cho RPC đủ 8 MiB. Một deadline cho slot, spawn, HTTP, retry và cleanup. Hủy/host chết → đóng job, chờ cây rồi trả lease.

## CLI, exit và parity

| Linux bin/ | Windows windows/ | Hành vi bắt buộc |
|---|---|---|
| worker-bridge | worker_bridge.py + routing.py | --engine auto/codex/codexN/cline/POOL, --account auto/accN, --role arch/code/ui/fast, --requires CSV, --chat, --status, --capabilities, --list-engines [--json], --reset-cooldown, --usage, --last, chuyển tiếp login và cờ engine |
| codex-bridge | codex_bridge.py | --login accN, --add-account, --account, --role, --model, --sandbox, --allow-high, --no-agents-md/--with-agents-md, --max-tool-tokens, --with-user-config, --persist, -i/--image, --status, --usage, --reset-cooldown [key], CODEX_HOME riêng |
| cline-bridge | cline_bridge.py | --profile id, plan read-only, session đúng profile, thinking none/low/medium/high |
| api-bridge | api_bridge.py + credentials.py | POOL_ID và stdin, HTTPS chat/completions, quota, balance, cooldown, watchdog |
| bridge_pools.py | bridge_pools.py + registry.py | discovery, validate, CRUD, hidden, priority, cache capabilities |
| bridge_slots.py | bridge_slots.py + lease.py | capacity, chờ, reserve, register, reap, release, cooldown |
| bridge_state.py | bridge_state.py + paths.py | project/run/attempt, resume, usage, log, recovery |

Cả bốn hỗ trợ -h/--help. Codex và Cline nhận prompt/--file, --cwd, --timeout giây, --plan, --thinking, --worktree, --raw, --resume, --json, --last. Giữ JSONL Codex, sandbox không hạ quyền. Auto theo priority/tier, capability, quota và slot. API chỉ chat thuần khi chỉ định trực tiếp hoặc auto --chat, chặn file/repo/resume/worktree cả lúc fallback. Chỉ retry khi safe_retry và effects=none trong hạn.

Lệnh riêng `launch.py setup status|dry-run|install|repair|uninstall|sync` ánh xạ setup.* (dry-run → dryRun), stdout JSON data. `rpc` exit 0 khi đã trả envelope hợp lệ kể cả ok=false. Không dùng exit thay error.code.

| Exit | Ý nghĩa |
|---|---|
| 0 | Thành công, help hoặc RPC đã trả lời |
| 1 | Lỗi chung, validation worker, policy, setup hoặc RPC không thể trả lời |
| 2 | Sai cú pháp launcher/setup hoặc arity api-bridge |
| 75 | UNAVAILABLE, hết lựa chọn khả dụng hoặc quota tạm thời theo Linux |
| 124 | TIMEOUT kể cả chờ slot |
| 130 | CANCELLED, Ctrl+C |
| khác | Giữ exit CLI khi Linux chuyển tiếp, ghi cli_rc gốc |

A3 khóa golden theo SHA trên cho stdout, stderr đã lọc, exit, rule và registry. Chỉ dùng fixture giả. Cổng phát hành cần Windows thật xác minh runtime offline, ACL, Job, kênh Cline, IDE nạp rule, rollback và parity Linux.
