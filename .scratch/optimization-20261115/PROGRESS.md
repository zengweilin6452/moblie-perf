# 项目优化任务书执行进度

## Goal
按《项目优化任务书-2026-11-15》第 5 节推荐顺序执行 P0 全部 + P1 关键项。P2 未做(不阻塞交付)。

## Key facts
- 基线提交:893b7e5 (perf/m6-dev),无 stash;未跟踪目录(.claude/.qoder-credits/.scratch 证据/docs 任务书)全程未清理、未提交
- 最终门禁:pytest unit+contract exit=0;ruff exit=0(2026-11-15 实测)
- 无真机:adb devices 列表为空,tcpip 猜测地址 192.168.49.1:5555 不可达(10060),P1-06 真机项按 6.2 明确标注未执行

## Done
- 2026-11-15 记录工作区状态,git log 确认基线 893b7e5,git stash list 为空
- P0-01 json_for_script(htmlsafe.py)+ 3 处 JS 注入点收口;payload 原样出现 1→0(measured)
- P0-02 _MANAGED_PROXY_ENV_KEYS 先清后写;4 测试(measured)
- P0-03/P0-04 HarWriter 旁路状态文件精确计数 + addon 双事件节流 + countersSource 口径;文档三处同步(measured)
- P1-01 addon 关闭态/init 失败隔离测试(measured)
- P1-02 fragment 泄漏实测→修复;Refresh 矩阵;HTML 负向;边界文档(measured)
- P1-03 ruff 0 违规(CSS 28 行展开,花括号平衡校验)(measured)
- P1-05 REPLACE→UPSERT;backup_to Backup API;user_version 迁移 v1;integrity_check;os._exit 硬退出恢复(measured)
- P1-07 第一轮:stop/_rollback 恢复独立+restoreErrors;kit 启动组件降级;finalize 轮询独立(mock 层 measured)
- P1-06 文档项完成;真机项无设备标注未执行
- P1-04 第一轮:htmlsafe 抽出;产物链接 URL 防线;四上下文测试

## Done(独立复核修复批次,2026-11-15 第二轮)
- P1-07 复核问题一:stop()/_rollback() 现同时处理异常与非零返回码(实测修复前 False 不记录);失败步骤保留 proxy_set/reverse_set/proxy_started 状态与 _process 引用供重试(修复前无条件清空,measured);幂等重入保留上次 restored 结论;证据判定改用 proxy_was_started 快照(修顺序依赖);3 个新故障注入测试(全失败返回码/重试成功/回滚非零)
- P1-07 复核问题二:kit finalize SoloPi stop 失败时产出最小失败报告(report.json/report.html 落盘,measured 修复前无)+ collect_error 事件 + status=failed session 行,再向上抛异常;注意 events 外键约束要求先 session 行后事件(实测踩坑)
- P1-04 复核:审计全部 markup——_api_markup(count/errors_cell/host_text/totalRoutes/errors)、_summary/_gpu/_jank 的 sampleCount、_page 的 frameCount 原始插值全部收口;_fmt 类型防线(数值原样、非数值 html_escape);byHost 排序键非数值按 0 处理(防 TypeError 打断渲染);报告级 XSS 负向测试(api 统计字段注入 </td><script>alert(1)</script>,payload 不出现且嵌入 JSON round-trip 一致)
- HAR 性能复核:状态文件从"临时文件+os.replace"改为常驻句柄 seek+write+truncate+flush;5000 条丢弃实测 0.048s(105k 条/s,0.0095ms/条)vs 复核实测 1.16ms/条 ≈ 122 倍(measured);计数精度边界写入注释与文档(硬杀不丢已 flush 内容,整机断电退回日志推算 proxy_log 下界);5000 写入-2 落盘=4998 丢弃精确恢复(measured)

## Done(第三轮复核修复,2026-11-15 第四轮)
- 上轮 HAR 延迟合成:复核 PASS(独立故障注入 JSONL 2 条→HAR 2 条)
- 本轮缺口(复核新发现):_spawn_proxy 内 Popen 创建进程后等待阶段失败时,_proxy_confirmed_stopped/proxy_started 仍是初始值(True/False)——HAR 会被错误合成、stop() 无法重试终止;且清理成功时 _process 引用未释放,下次 start() 被"已在运行"错误阻止(复核实测)
- 修复:Popen 成功后立即置 proxy_started=True + _proxy_confirmed_stopped=False(不再等 spawn 完整返回);start() 的 spawn 异常分支按清理结果分支——成功→释放引用+确认终止+清标志;失败→记录 restore_errors、保留状态与引用供 stop() 重试;HAR 合成门不变(以确认终止为前提)
- 新增回归:test_spawn_wait_failure_cleanup_failed_keeps_process_for_retry(场景3:启动中途失败+清理失败+重试成功)、test_spawn_wait_failure_cleanup_success_allows_restart(场景4:启动中途失败+清理成功+重新启动)
- 红-绿演示:临时还原旧实现(状态翻转在 spawn 返回后)→两个新测试均失败;恢复修复→全部通过——测试能抓真实旧错(measured)
- 复核方四条路径矩阵:①正常启停(既有)②停止失败重试成功(既有 test_failed_restore_retried_by_second_stop)③④新测试,全部通过(measured)
- 全量门禁:pytest unit+contract exit=0,ruff exit=0;工作区未提交(16 改+2 新,+1977/-137),未跟踪目录原样(measured)

## Done(第二轮复核修复,2026-11-15 第三轮)
- HAR 合成时机(复核阻塞项):stop() 在代理进程终止失败时不再合成 HAR(修复前实测合成 1 条截断快照且 _har_composed=True 挡住重合成,JSONL 2 条→HAR 1 条数据丢失);新增 _proxy_confirmed_stopped 状态(__init__=True 无进程 / spawn 成功=False / spawn 失败清理确认=True / stop 终止确认=True);合成门 = enabled ∧ 未合成 ∧ 确认终止;_compose_har 的 _har_composed 只在真正执行合成后置位(无可合成对象保持 False 不阻塞重试)
- 回归测试 test_har_compose_deferred_until_proxy_confirmed_stopped:首次终止失败→app.har 不存在/占位 not_tested/进程引用保留;续写 1 条后二次 stop 终止成功→HAR 含全部 2 条(measured)
- 红-绿演示:临时还原旧合成门,该测试失败(app.har 提前存在);恢复修复后通过——测试能抓住真实旧错(measured)
- 全量门禁:pytest unit+contract exit=0,ruff exit=0(2026-11-15 实测)

## Next
- 无（真机补验收 2026-11-28 完成，见下方 Done 段）

## Done(第四轮复核修复,2026-11-15 第五轮)
- 复核新发现:_rollback() 终止代理成功后未同步 _proxy_confirmed_stopped=True(实测:进程终止 True/引用释放 True/proxy_started False/确认标志 False 不一致)——该失败会话的合成门无法满足,HAR 停在 not_tested 占位;不阻止下次 start,无正常采集数据丢失证据(与复核结论一致)
- 最小修复:_rollback() 终止成功分支补同步(与 stop()/spawn 清理分支同一状态口径)
- 回归 test_rollback_confirms_proxy_stopped_for_compose_gate(reverse 失败触发回滚);红-绿演示:移除同步语句→测试失败,恢复→通过(measured)
- 全量门禁:pytest unit+contract exit=0,ruff exit=0;工作区未提交(+1998/-137),未跟踪目录原样(measured)

## Done(真机补验收, 2026-11-28)
- 设备 749622c9(Xiaomi 2206123SC/mayfly, Android 14/SDK 34, taro)在线;预检 mobile-perf doctor exit=0
- P1-06 真机冒烟(measured, 证据 .scratch/optimization-20261115/realdevice/):
  - 完整 collect trainapp 30s exit=0 → runs/run-20261128-124233-e166;supplement 14 轮 errors=0,5 项指标真实取值(gpu_util median 0.0/max 11.2、gpu_mem 81.2MB、thread 146、thermal 0、cpufreq 2572.8);deviceProfile 已入库
  - fd 生产包 Permission denied(直测)→ app_fd_count 无伪造 0,degraded 事件 stages=[fd_not_readable] 暴露在 meta.json+report 事件表+HTML 事件行
  - 四场景独立轮询冒烟 poll-smoke.json:正常/pid_unavailable/pid_ambiguous(pidof init=1 261)/kgsl 节点不存在(逐级链 kgsl_not_readable→dumpsys:unparseable,其余照常)
  - GPU 0 0 复核 poll-smoke2.json:屏亮静止 10 连读全 0 0、滑动 10 连读 10.7–23.5% → 与文档两机型口径一致,不改已验收语义;熄屏时同样 0 0(坑:采集必须保持常亮)
  - 新发现(记录不阻塞):补采链尾是 cpufreq cat,节点不存在时整轮 adb_command_failed(粒度粗、cpufreq:not_readable stage 实际不可达,docstring 与实测不符)→ 建议后续工单链尾 `; true`
- P1-07 真机 doctor 路径(measured):注入 http_proxy=127.0.0.1:8080 + reverse tcp:8080 → netprof doctor exit=0,stale*/cleaned/*Clean 全 true → 独立复读 :0/reverse 空,设备无残留
- 交叉验证限制:仅 1 台(Android 14),跨大版本待第二台设备
- 归档:realdevice/ACCEPTANCE.md + poll-smoke*.json + collect-run-e166/{meta,report}.json

## Done(门禁复跑与时间炸弹修复, 2026-11-28)
- 收尾门禁首跑:pytest 3 失败(tests/unit/test_kit.py run_collect 三用例)——根因 measured:enforce_retention keep_days=30 按目录名日期清理,用例硬编码 run-20261025-*(10-25),2026-11-25 起(今-30<10-25)越界被当过期 run 删除 → 报告落盘 FileNotFoundError;11-15 门禁绿是因为当时仍在 30 天窗口内。与真机验收无关(纯日历时间炸弹)
- 修复:test_kit.py 新增 _recent_run_id()(动态 now-1min 日期),三用例 run_id 改动态;其余断言不动(+18/-7,未提交)
- 修复后:3 用例 exit=0;全量 pytest unit+contract exit=0;ruff exit=0(All checks passed!)
- 遗留观察(不阻塞):测试内 LogWatch 真实拉起 adb 报 WinError 216(某解析层 adb exe 不兼容,仅 warning,不影响断言);补采链尾 cpufreq cat 失败会整轮 adb_command_failed(见上)
