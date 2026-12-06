import {
  BarChart,
  Callout,
  ChartComparisonGrid,
  ChartContainer,
  H1,
  LineChart,
  MetricsGrid,
  PieChart,
  ReportSection,
  ReportShell,
  Stack,
  Table,
  Text,
  type MetricItem,
} from "qoder/canvas";

// —— 报告数据契约（由 scripts/lib/breakdown.mjs 产出，plugin 注入）——
interface CatRow {
  key: string;
  label: string;
  tokens: number;
  share: number;
}
interface ToolRow {
  tool: string;
  tokens: number;
  calls: number;
  /** 平均每次调用带来的重发 token；无调用记录时 null（不给 0） */
  perCall?: number | null;
  share: number;
}
interface FileRow {
  attr: string;
  label: string;
  kind: string;
  tool: string | null;
  selfTokens: number;
  reads: number;
  trips: number;
  billed: number;
  /** 单次读取的总代价（含此后每一程重发）；reads=0 时 null */
  perRead?: number | null;
  share: number;
}
interface ReqRow {
  index: number;
  time: string | null;
  ratio: number;
  inputTokens: number;
  /** 代理或转录任一有真值即非 null；两者都没则 null（不写 0） */
  outputTokens?: number | null;
  /** proxy=代理实测 / transcript-tokens=转录 input_tokens / transcript-ratio=转录 ratio×window */
  usageSource?: "proxy" | "transcript-tokens" | "transcript-ratio" | "transcript";
  credits: number;
  originalCredits: number;
  afterCompact: boolean;
}
interface CatChild {
  tool: string | null;
  label: string;
  kind: string | null;
  tokens: number;
  share: number;
  catShare: number;
  trips: number;
}
interface CatDetail {
  key: string;
  label: string;
  tokens: number;
  share: number;
  children: CatChild[];
}
interface SubagentRow {
  agentId: string;
  agentType: string | null;
  description: string | null;
  toolUseId: string | null;
  roundTrips: number;
  billedInputTokens: number;
  peakContextRatio: number;
  credits: number;
  originalCredits: number;
  error: string | null;
}
interface SubagentTotals {
  roundTrips: number;
  billedInputTokens: number;
  credits: number;
  originalCredits: number;
}
interface Subagents {
  scanned: boolean;
  dir: string | null;
  /** 试过的候选目录；用于区分「真没子代理」与「路径没找对」。 */
  probedPaths?: string[];
  /** ok=已汇总 / no-dir=无子代理目录 / dir-empty=目录在但无 agent 文件 / no-usage=有文件但转录无 usage / error=读取抛错 */
  reason?: string;
  count: number;
  items: SubagentRow[];
  totals: SubagentTotals;
  combined: SubagentTotals;
}
/** 逐项可用性：报告里每个数字到底是模型上报的真值、按真值推导、回退默认、手工录入，还是本地根本没有。
 *  v2 旧报告没这个对象，故全部字段可选，读取时一律走默认值（旧报告只可能来自桌面端富转录）。 */
type Avail = "measured" | "derived" | "fallback" | "manual" | "unavailable";
interface Availability {
  credits?: Avail;
  roundTrips?: Avail;
  contextRatio?: Avail;
  tokens?: Avail;
  /** 输出 token：代理或转录 output_tokens 任一有真值即 measured */
  outputTokens?: Avail;
  /** 缓存命中 token：代理或转录 cache_read_input_tokens 任一有真值即 measured */
  cachedTokens?: Avail;
  categoryShare?: Avail;
  toolShare?: Avail;
  fileShare?: Avail;
  systemPrompt?: Avail;
  contextWindow?: Avail;
  compactions?: Avail;
  compactionCost?: Avail;
  model?: Avail;
  title?: Avail;
  toolCalls?: Avail;
  fileReads?: Avail;
  userTurns?: Avail;
  /** 用户压缩阈值：manual 覆盖 → manual；默认 200K → fallback */
  userContextLimit?: Avail;
}
/** 官方 UI 真值（手工录入，来自 .qoder-credits/overrides/<sessionId>.json）。
 *  IDE 端转录不含 usage，本地算不出 Credits，这是唯一的真值通道；绝不覆盖 totals，只并列展示。 */
interface ManualTruth {
  file?: string;
  credits: number | null;
  originalCredits: number | null;
  model: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMin: number | null;
  note: string | null;
  /** 手工锁定模型窗口（如 qwen3-max=1000000），优先于 runtime-config / 反推 / fallback */
  contextWindow?: number | null;
  /** 手工指定 Qoder 压缩触发阈值（默认 200000），驱动 peakUserAdvice */
  userContextLimit?: number | null;
  /** 本地 credits ÷ 官方真值。有子代理时拿 combined 比（官方 UI 扣费 = 主链 + 子代理），
   *  否则覆盖率会被系统性低估（实测 ca2f7834：主链比 0.46、combined 比 0.89）。 */
  localCoverage?: number | null;
  /** main=只比主链 / combined=比主链+子代理 */
  localScope?: "main" | "combined";
  /** 参与对账的本地 credits（按 localScope 取 totals.credits 或 subagents.combined.credits） */
  localCredits?: number | null;
}
/** 峰值占比的「该不该压」结论。阈值算在数据层（breakdown.mjs peakAdvice），
 *  这里只管展示——否则 Canvas 与终端各持一套阈值迟早走偏。tone 直接喂 Callout。 */
interface PeakAdvice {
  level: "low" | "mid" | "sweet" | "high" | "over";
  tone: "info" | "success" | "warning" | "danger";
  text: string;
}
/** 一次压缩 = 一笔普通模型调用（整份上下文当 prompt、摘要当 completion），是会话里单笔最贵的开销。
 *  pre/post 是客户端自估口径；proxy 是能在代理日志里唯一对上时回填的供应商实测值，对不上就 null。 */
interface CompactionEvent {
  index: number;
  at: string | null;
  trigger: string | null;
  preTokens: number | null;
  postTokens: number | null;
  messagesSummarized: number | null;
  /** 压缩后首轮的往返序号与实测输入 = 压缩把上下文压到的地板 */
  nextRequestIndex: number | null;
  nextInputTokens: number | null;
  savedTokens: number | null;
  /** 数据层归一后的生效值：有代理实测就用实测，否则是客户端自估。
   *  渲染端直接取这两个，别自己按 proxy 分支——否则会与合计的口径分叉。 */
  effectiveInputTokens?: number | null;
  effectiveOutputTokens?: number | null;
  proxy?: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number | null;
    ms: number | null;
    matchedBy: string;
  } | null;
}
interface CompactionCost {
  count: number;
  items: CompactionEvent[];
  /** measured = items 里有几笔拿到了供应商实测（其余为客户端自估） */
  totals: { preTokens: number; postTokens: number; savedTokens: number; measured?: number };
}
/** 链路健康度：代理覆盖率 + 最近记录时间 + 最近若干笔的三方归因计数。
 *  逐笔明细属于排障（CLI --request-log），报告只给一行结论。 */
interface LinkHealth {
  matched: number;
  requests: number;
  coverage: number;
  /** proxy / transcript-tokens / transcript-ratio / mixed / transcript（v3 旧报告）/ null */
  usageSource?: "proxy" | "transcript-tokens" | "transcript-ratio" | "mixed" | "transcript" | null;
  /** 三档拆分：代理实测 / 转录 input_tokens / 转录 ratio×window */
  breakdown?: { proxy: number; transcriptTokens: number; transcriptRatio: number };
  logRecords?: number;
  lastRecordAt?: string | null;
  /** 参与归因的最近笔数；0 = 运行中的代理是旧版或还没记到诊断 */
  recentRequests?: number;
  proxyErrors?: number | null;
  upstreamRejected?: number | null;
  aborted?: number | null;
  truncated?: number | null;
  noUsage?: number | null;
  slowestMs?: number | null;
  /** 被更新流量推翻的那条陈旧拉起失败记录；null = 没有 */
  supersededFailure?: { error: string; port?: number; at?: string | null } | null;
}
interface Report {
  schemaVersion: number;
  generatedAt: string;
  pluginVersion?: string;
  /** 转录来自哪一代客户端：桌面端富转录有 usage 真值，IDE 端精简转录没有。v2 旧报告无此字段。 */
  source?: "desktop-rich" | "ide-lite" | "unknown";
  /** usage 数字的来源：proxy=代理实测 / transcript-tokens=转录 input_tokens 真值 /
   *  transcript-ratio=转录 ratio×window 推导 / mixed=多档混合 / transcript=v3 旧报告兼容。无 usage 时 null。 */
  usageSource?: "proxy" | "transcript-tokens" | "transcript-ratio" | "mixed" | "transcript" | null;
  /** 可直接粘贴执行的插件入口命令（generate.mjs 用 proxy.mjs 的 selfCmd() 注入）。
   *  Windows 上是插件自带启动器的绝对路径，不要求用户装 Node；模板是静态文本，拿不到就只能硬编码。 */
  selfCmd?: string | null;
  /** 链路健康度一行结论（逐笔明细留给 CLI --request-log） */
  linkHealth?: LinkHealth | null;
  /** 代理 join 诊断（lib/proxylog.mjs）+ 配置/状态（generate.mjs 注入） */
  proxy?: {
    matched: number;
    requests: number;
    /** 三档拆分：代理实测 / 转录 input_tokens / 转录 ratio×window */
    breakdown?: { proxy: number; transcriptTokens: number; transcriptRatio: number };
    logPath?: string;
    logExists?: boolean;
    logRecords?: number;
    /** config.json 里 upstream 合法 = 用户已配置代理 */
    configured?: boolean;
    enabled?: boolean;
    port?: number;
    /** 最近一条代理记录的时间；null = 从无流量 */
    lastRecordAt?: string | null;
    /** 已配置但长期零流量（多半已改回官方模型）——软提示可 --stop-proxy */
    dormant?: boolean;
    /** 最近一次自动拉起失败（如端口被占）；ok 时为 null */
    status?: { error: string; port?: number; at?: string | null } | null;
    /** status 那条失败记录是否已被更新的流量推翻（代理在它之后还记到了流量）。
     *  status.json 只写不清，陈旧失败会把用户推去改本来正确的 Base URL，故必须判掉。 */
    statusSuperseded?: boolean;
  };
  availability?: Availability;
  manual?: ManualTruth | null;
  session: {
    id: string | null;
    title: string | null;
    /** custom-title / first-user / session-id —— 令产物文件名可解释 */
    titleSource?: string;
    model: string | null;
    /** runtime-config / manual / unavailable */
    modelSource?: string;
    cwd: string | null;
    turns: number;
    roundTrips: number;
    compactions: number;
    startedAt: string | null;
    endedAt: string | null;
  };
  context: {
    contextWindow: number;
    /** runtime-config=实测 / derived-from-usage=从 usage 反推 / manual=ManualTruth 手工锁定 /
     *  fallback=读不到静默回退 200000 / caller=调用方传入（旧枚举，兼容）。
     *  报告里每个 token 数字都要乘它，回退时必须标出来。 */
    contextWindowSource?: string;
    systemPromptTokens: number;
    netContextTokens: number;
    /** 峰值 = 当前窗口口径：自最近一次压缩起算，压缩边界处归零重新累积 */
    peakContextTokens: number;
    peakContextRatio: number;
    /** 本场历史峰值（跨压缩）；整场没压缩过时与上面相等 */
    peakSessionTokens?: number;
    peakSessionRatio?: number;
    /** 历史峰值是否值得单独交代（与当前窗口峰值相差 ≥1 个百分点），渲染端直接取用不再自判 */
    peakSessionNotable?: boolean;
    /** 峰值占比的「该不该压」结论（对模型窗口）；无有效占比时 null */
    peakAdvice?: PeakAdvice | null;
    /** 用户压缩阈值（Qoder 自动触发点），与模型窗口独立。默认 200000，ManualTruth 可覆盖 */
    userContextLimit?: number;
    /** default=内置 200K / manual=overrides 手写 / config=插件配置 / derived=实测反推 */
    userContextLimitSource?: "default" | "manual" | "config" | "derived";
    /** peakContextTokens ÷ userContextLimit */
    peakUserRatio?: number;
    /** 对用户阈值的「快自动压缩了吗」结论；与 peakAdvice 可矛盾（模型窗口未满但用户阈值已超） */
    peakUserAdvice?: PeakAdvice | null;
    /** v3.2 当前占用头条口径：段内单调递增 ⇒ 峰值≡当前，故以 netContextTokens 作头条，peak 退灰字 */
    currentContextTokens?: number;
    netUserRatio?: number;
    netUserAdvice?: PeakAdvice | null;
    netWindowRatio?: number;
    /** v3.2 自动压缩自校准：本场 trigger=auto 的实际触发点（无需外部配置）与「阈值是否被强制」判定 */
    observedAutoCompactions?: number;
    observedAutoTriggerTokens?: number | null;
    autoTriggerRatio?: number | null;
    thresholdNotEnforced?: boolean;
  };
  totals: {
    billedInputTokens: number;
    netContextTokens: number;
    peakContextTokens: number;
    amplification: number;
    attributedTokens: number;
    coverage: number;
    credits: number;
    originalCredits: number;
    /** 输出 token 总量：仅代理路径有真值，否则 0 且 availability.outputTokens=unavailable */
    outputTokens?: number;
    /** 供应商上下文缓存命中的那部分 prompt：仅代理路径有真值 */
    cachedTokens?: number;
    cachedTrips?: number;
    /** 缓存命中 ÷ 计费输入总量（全局实测约 91.5%：重复叠加的前缀正是缓存的命中对象） */
    cachedShare?: number;
    /** 两个不依赖 usage 的计数，IDE 端占比全缺时仍有可展示的真值 */
    toolCalls?: number;
    fileReads?: number;
  };
  /** credits 的分子到底覆盖了多少：与计费输入总量并排展示时，部分覆盖不说就等于把局部真值当全量。 */
  creditsCoverage?: {
    /** 真正累加进 totals.credits 的往返数 */
    trips: number;
    roundTrips: number;
    /** 这些往返的计费输入之和 */
    tokens: number;
    tokenShare: number;
    /** trips === roundTrips：全覆盖时不必再啰嗦覆盖范围 */
    full: boolean;
  };
  /** 压缩单笔成本（此前只显示「压缩 N 次」，而它是会话里单笔最贵的调用） */
  compactionCost?: CompactionCost;
  byCategory: CatRow[];
  byCategoryDetail: CatDetail[];
  byTool: ToolRow[];
  byFile: FileRow[];
  byRequest: ReqRow[];
  subagents?: Subagents;
  identity: { sumAttributed: number; billedInputTokens: number; absDiff: number; ok: boolean | null };
}

// 注入点：下一行的 REPORT 初值会被 render-canvas.mjs 按整行替换为真实报告 JSON。
const REPORT = {"schemaVersion":3.2,"generatedAt":"2026-11-11T14:00:53.458Z","source":"desktop-rich","usageSource":"transcript-ratio","availability":{"credits":"measured","roundTrips":"measured","contextRatio":"measured","tokens":"derived","outputTokens":"unavailable","cachedTokens":"unavailable","categoryShare":"derived","toolShare":"derived","fileShare":"derived","systemPrompt":"derived","contextWindow":"fallback","compactions":"measured","compactionCost":"measured","model":"measured","title":"measured","toolCalls":"measured","fileReads":"measured","userTurns":"measured","userContextLimit":"fallback"},"session":{"id":"3820559f-6551-445a-b26c-06d4ef5235cc","title":"优化一下这个测试报告的展示","titleSource":"first-user","model":"qmodel_latest","modelSource":"runtime-config","cwd":"D:\\workspace\\claudecode-test\\moblie-xn","turns":6,"roundTrips":141,"compactions":1,"startedAt":"2026-11-11T13:09:15.797Z","endedAt":"2026-11-11T14:00:53.148Z"},"context":{"contextWindow":200000,"contextWindowSource":"fallback","systemPromptTokens":20974,"netContextTokens":31502,"peakContextTokens":146775,"peakContextRatio":0.733875,"peakSessionTokens":162072,"peakSessionRatio":0.81036,"peakSessionNotable":true,"peakAdvice":{"level":"sweet","tone":"success","text":"正处性价比区间（65–85%）。此时压一次每轮省得最多，且第一轮就回本"},"userContextLimit":200000,"userContextLimitSource":"default","peakUserRatio":0.733875,"peakUserAdvice":{"level":"sweet","tone":"success","text":"正处性价比区间（65–85%）。此时压一次每轮省得最多，且第一轮就回本"},"currentContextTokens":31502,"netUserRatio":0.15751,"netUserAdvice":{"level":"low","tone":"info","text":"低于盈亏线（39%）。此时压缩在 token 上是亏的：省下的还不够付摘要输出加压缩后重读，别压"},"netWindowRatio":0.15751,"observedAutoCompactions":1,"observedAutoTriggerTokens":167274,"autoTriggerRatio":0.83637,"thresholdNotEnforced":false},"totals":{"billedInputTokens":13858102,"netContextTokens":31502,"peakContextTokens":146775,"amplification":439.91,"attributedTokens":13858102,"coverage":1,"credits":147.571,"originalCredits":716.631,"outputTokens":0,"cachedTokens":0,"cachedTrips":0,"cachedShare":0,"toolCalls":177,"fileReads":69},"creditsCoverage":{"trips":141,"roundTrips":141,"tokens":13858102,"tokenShare":0.9999999711360185,"full":true},"compactionCost":{"count":1,"items":[{"index":1,"at":"2026-11-11T13:31:05.668Z","trigger":"auto","preTokens":167274,"postTokens":5250,"messagesSummarized":163,"nextRequestIndex":37,"nextInputTokens":50607,"savedTokens":116667,"proxy":null,"effectiveInputTokens":167274,"effectiveOutputTokens":5250}],"totals":{"preTokens":167274,"postTokens":5250,"savedTokens":116667,"measured":0}},"proxy":{"matched":0,"requests":141,"breakdown":{"proxy":0,"transcriptTokens":0,"transcriptRatio":141},"logPath":"C:\\Users\\williamzeng\\.qoder-credits-proxy\\usage.jsonl","logExists":false,"logRecords":0,"configured":false,"enabled":true,"port":49787,"lastRecordAt":null,"dormant":false,"status":null,"statusSuperseded":false},"byCategory":[{"key":"tool_result","label":"工具返回","tokens":4192206,"share":0.302509426362045},{"key":"system","label":"系统提示词","tokens":2957334,"share":0.21340108479501738},{"key":"compact_summary","label":"压缩摘要","tokens":483614,"share":0.034897557354280156},{"key":"assistant_thinking","label":"模型思考","tokens":1424545,"share":0.10279509007773845},{"key":"assistant_tool_use","label":"工具调用","tokens":1066506,"share":0.0769589891199655},{"key":"assistant_text","label":"模型回复","tokens":35795,"share":0.0025829457367479063},{"key":"user_input","label":"用户输入","tokens":609180,"share":0.043958428672809864},{"key":"attachment","label":"附件/技能","tokens":3088922,"share":0.22289644901741526}],"byCategoryDetail":[{"key":"tool_result","label":"工具返回","tokens":4192206,"share":0.302509426362045,"children":[{"tool":"Read","label":"src/mobile_perf/report.py","kind":"read","tokens":2167512,"share":0.15640756613725643,"catShare":0.5170336938527892,"trips":544},{"tool":"Bash","label":"（无路径）","kind":"shell","tokens":834697,"share":0.06023172830195326,"catShare":0.19910694693482905,"trips":3207},{"tool":"Read","label":"tests/unit/test_report.py","kind":"read","tokens":271746,"share":0.019609151345684264,"catShare":0.0648216208714631,"trips":26},{"tool":"Read","label":"C:/Users/williamzeng/.agents/skills/ui/references/design-reference.md","kind":"read","tokens":266981,"share":0.019265362892309096,"catShare":0.06368516553018815,"trips":30},{"tool":"Read","label":"D:/workspace/workbuddyspace/docs/Agent对齐入口.md","kind":"read","tokens":209864,"share":0.015143772701082645,"catShare":0.050060498554377254,"trips":34},{"tool":"Read","label":"C:/Users/williamzeng/.qoder-cn/memory/feedback-workbench-preflight-protocol.md","kind":"read","tokens":64261,"share":0.004637069239039652,"catShare":0.015328676844238175,"trips":35},{"tool":"Edit","label":"src/mobile_perf/report.py","kind":"write","tokens":54564,"share":0.0039373078032661785,"catShare":0.013015487982030638,"trips":2122},{"tool":"Read","label":".scratch/report-redesign/cdp_shots.js","kind":"read","tokens":53036,"share":0.003827106210060162,"catShare":0.012651196546450291,"trips":60},{"tool":"Read","label":"D:/workspace/qoderworktest/projects/app-performance-auto/overview.md","kind":"read","tokens":51668,"share":0.0037283466818545585,"catShare":0.01232472894048747,"trips":32},{"tool":"Glob","label":"**/*.html","kind":"search","tokens":33811,"share":0.002439811815002401,"catShare":0.008065242278045314,"trips":35},{"tool":"Glob","label":"**/*report*","kind":"search","tokens":28828,"share":0.0020802606001599426,"catShare":0.00687668025812285,"trips":35},{"tool":"Read","label":"C:/Users/williamzeng/.agents/skills/ui/references/design-data-viz.md","kind":"read","tokens":23036,"share":0.0016622443421971961,"catShare":0.005494851390871414,"trips":30},{"tool":"Read","label":"src/mobile_perf/metrics.py","kind":"read","tokens":18938,"share":0.0013665670516817918,"catShare":0.0045174362601391365,"trips":9},{"tool":"Grep","label":"src/mobile_perf/report.py","kind":"search","tokens":16944,"share":0.0012226942712144345,"catShare":0.00404183858307644,"trips":176},{"tool":"Read","label":"D:/workspace/workbuddyspace/log/2026-11-11.md","kind":"read","tokens":14585,"share":0.0010524706429745076,"catShare":0.003479133379846831,"trips":34},{"tool":null,"label":"其他 25 项","kind":null,"tokens":81735,"share":0.005897966326307215,"catShare":0.019496801793040645,"trips":1413}]},{"key":"system","label":"系统提示词","tokens":2957334,"share":0.21340108479501738,"children":[]},{"key":"compact_summary","label":"压缩摘要","tokens":483614,"share":0.034897557354280156,"children":[]},{"key":"assistant_thinking","label":"模型思考","tokens":1424545,"share":0.10279509007773845,"children":[]},{"key":"assistant_tool_use","label":"工具调用","tokens":1066506,"share":0.0769589891199655,"children":[{"tool":"Edit","label":"src/mobile_perf/report.py","kind":"write","tokens":646202,"share":0.04662987365203579,"catShare":0.605905485314367,"trips":2122},{"tool":"Bash","label":"（无路径）","kind":"shell","tokens":324913,"share":0.023445718750946528,"catShare":0.3046521143150514,"trips":3207},{"tool":"Write","label":".scratch/report-redesign/cdp_shots.js","kind":"write","tokens":20462,"share":0.001476537920180732,"catShare":0.01918603579731368,"trips":17},{"tool":"Read","label":"src/mobile_perf/report.py","kind":"read","tokens":12826,"share":0.0009255114993473279,"catShare":0.012026035034122117,"trips":544},{"tool":"TaskCreate","label":"（无路径）","kind":"other","tokens":11577,"share":0.0008354086110942909,"catShare":0.010855244080610728,"trips":116},{"tool":"Edit","label":".scratch/report-redesign/cdp_shots.js","kind":"write","tokens":6001,"share":0.0004330505250200469,"catShare":0.005627029798234453,"trips":13},{"tool":"mcp_call","label":"（无路径）","kind":"other","tokens":5488,"share":0.0003959941676141174,"catShare":0.005145521948018734,"trips":67},{"tool":"Grep","label":"src/mobile_perf/report.py","kind":"search","tokens":5120,"share":0.0003694251678697846,"catShare":0.004800286127640215,"trips":176},{"tool":"Write","label":".scratch/report-redesign/log-request.json","kind":"write","tokens":3715,"share":0.00026809941820775423,"catShare":0.003483666057383297,"trips":23},{"tool":"Write","label":".scratch/report-redesign/pitfall-request.json","kind":"write","tokens":2857,"share":0.00020617619300491335,"catShare":0.002679039776412876,"trips":23},{"tool":"Skill","label":"（无路径）","kind":"other","tokens":2385,"share":0.00017210219515308094,"catShare":0.002236284508425701,"trips":31},{"tool":"TaskUpdate","label":"（无路径）","kind":"other","tokens":1986,"share":0.00014329473571591834,"catShare":0.0018619622912736953,"trips":293},{"tool":"Read","label":".scratch/report-redesign/after-1280-viewport.png","kind":"read","tokens":1588,"share":0.00011458861692649063,"catShare":0.0014889568877765166,"trips":72},{"tool":"Read","label":".scratch/report-redesign/after-1280-full.png","kind":"read","tokens":1502,"share":0.0001083963594143516,"catShare":0.0014084951043909996,"trips":71},{"tool":"Read","label":".scratch/report-redesign/crop-combined.png","kind":"read","tokens":1448,"share":0.00010446810408410604,"catShare":0.0013574516151876512,"trips":69},{"tool":null,"label":"其他 25 项","kind":null,"tokens":18436,"share":0.0013303432033505678,"catShare":0.017286391343794776,"trips":978}]},{"key":"assistant_text","label":"模型回复","tokens":35795,"share":0.0025829457367479063,"children":[]},{"key":"user_input","label":"用户输入","tokens":609180,"share":0.043958428672809864,"children":[]},{"key":"attachment","label":"附件/技能","tokens":3088922,"share":0.22289644901741526,"children":[]}],"byTool":[{"tool":"Read","tokens":3231536,"calls":32,"perCall":100986,"share":0.2331875237208564},{"tool":"Bash","tokens":1159611,"calls":89,"perCall":13029,"share":0.08367744705289971},{"tool":"Edit","tokens":707478,"calls":30,"perCall":23583,"share":0.05105155648699154},{"tool":"Glob","tokens":63114,"calls":2,"perCall":31557,"share":0.0045543153880044825},{"tool":"Write","tokens":28330,"calls":3,"perCall":9443,"share":0.0020442948621131963},{"tool":"Grep","tokens":22064,"calls":2,"perCall":11032,"share":0.0015921194390842203},{"tool":"mcp_get","tokens":14743,"calls":3,"perCall":4914,"share":0.0010638329346187253},{"tool":"TaskCreate","tokens":14636,"calls":4,"perCall":3659,"share":0.001056127363457271},{"tool":"mcp_call","tokens":11331,"calls":3,"perCall":3777,"share":0.0008176169061317596},{"tool":"TaskUpdate","tokens":3310,"calls":8,"perCall":414,"share":0.00023882455952653088},{"tool":"Skill","tokens":2560,"calls":1,"perCall":2560,"share":0.00018475676832610158}],"byFile":[{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\report.py","label":"src/mobile_perf/report.py","kind":"read","tool":"Read","selfTokens":52185,"reads":37,"trips":5684,"billed":2903167,"perRead":78464,"share":0.20949237853099317},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_report.py","label":"tests/unit/test_report.py","kind":"read","tool":"Read","selfTokens":9209,"reads":1,"trips":52,"billed":272396,"perRead":272396,"share":0.019656109147970648},{"attr":"file:C:\\Users\\williamzeng\\.agents\\skills\\ui\\references\\design-reference.md","label":"C:/Users/williamzeng/.agents/skills/ui/references/design-reference.md","kind":"read","tool":"Read","selfTokens":7881,"reads":1,"trips":60,"billed":267763,"perRead":267763,"share":0.01932175171217714},{"attr":"file:D:\\workspace\\workbuddyspace\\docs\\Agent对齐入口.md","label":"D:/workspace/workbuddyspace/docs/Agent对齐入口.md","kind":"read","tool":"Read","selfTokens":5489,"reads":1,"trips":68,"billed":210631,"perRead":210631,"share":0.015199153109570785},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\cdp_shots.js","label":".scratch/report-redesign/cdp_shots.js","kind":"write","tool":"Write","selfTokens":2733,"reads":3,"trips":180,"billed":82212,"perRead":27404,"share":0.005932392950468503},{"attr":"file:C:\\Users\\williamzeng\\.qoder-cn\\memory\\feedback-workbench-preflight-protocol.md","label":"C:/Users/williamzeng/.qoder-cn/memory/feedback-workbench-preflight-protocol.md","kind":"read","tool":"Read","selfTokens":1650,"reads":1,"trips":70,"billed":65250,"perRead":65250,"share":0.0047084087657941085},{"attr":"file:D:\\workspace\\qoderworktest\\projects\\app-performance-auto\\overview.md","label":"D:/workspace/qoderworktest/projects/app-performance-auto/overview.md","kind":"read","tool":"Read","selfTokens":1451,"reads":1,"trips":64,"billed":52463,"perRead":52463,"share":0.0037857460009593866},{"attr":"file:**/*.html","label":"**/*.html","kind":"search","tool":"Glob","selfTokens":861,"reads":1,"trips":70,"billed":34048,"perRead":34048,"share":0.0024569333014234705},{"attr":"file:**/*report*","label":"**/*report*","kind":"search","tool":"Glob","selfTokens":735,"reads":1,"trips":70,"billed":29066,"perRead":29066,"share":0.002097382086581012},{"attr":"file:C:\\Users\\williamzeng\\.agents\\skills\\ui\\references\\design-data-viz.md","label":"C:/Users/williamzeng/.agents/skills/ui/references/design-data-viz.md","kind":"read","tool":"Read","selfTokens":701,"reads":1,"trips":60,"billed":23817,"perRead":23817,"share":0.0017186331620652423},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\metrics.py","label":"src/mobile_perf/metrics.py","kind":"read","tool":"Read","selfTokens":3840,"reads":2,"trips":18,"billed":19225,"perRead":9613,"share":0.0013872940873216062},{"attr":"file:D:\\workspace\\workbuddyspace\\log\\2026-11-11.md","label":"D:/workspace/workbuddyspace/log/2026-11-11.md","kind":"read","tool":"Read","selfTokens":865,"reads":1,"trips":68,"billed":14860,"perRead":14860,"share":0.0010723051898385736},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\mobile-perf\\issues\\04-report-trend.md","label":".scratch/mobile-perf/issues/04-report-trend.md","kind":"read","tool":"Read","selfTokens":373,"reads":1,"trips":50,"billed":10608,"perRead":10608,"share":0.0007654769000931505},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\after-1280-viewport.png","label":".scratch/report-redesign/after-1280-viewport.png","kind":"read","tool":"Read","selfTokens":112,"reads":1,"trips":144,"billed":6587,"perRead":6587,"share":0.00047533055910247974},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\after-1280-full.png","label":".scratch/report-redesign/after-1280-full.png","kind":"read","tool":"Read","selfTokens":110,"reads":1,"trips":142,"billed":6355,"perRead":6355,"share":0.00045859998213764125},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop-combined.png","label":".scratch/report-redesign/crop-combined.png","kind":"read","tool":"Read","selfTokens":110,"reads":1,"trips":138,"billed":6125,"perRead":6125,"share":0.0004419804403558332},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop-summary.png","label":".scratch/report-redesign/crop-summary.png","kind":"read","tool":"Read","selfTokens":109,"reads":1,"trips":132,"billed":5717,"perRead":5717,"share":0.0004125421612951287},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop3-fps.png","label":".scratch/report-redesign/crop3-fps.png","kind":"read","tool":"Read","selfTokens":109,"reads":1,"trips":110,"billed":4417,"perRead":4417,"share":0.00031869979759205613},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop3-375-top.png","label":".scratch/report-redesign/crop3-375-top.png","kind":"read","tool":"Read","selfTokens":110,"reads":1,"trips":108,"billed":4337,"perRead":4337,"share":0.00031294620538145385},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop3-375-kpi.png","label":".scratch/report-redesign/crop3-375-kpi.png","kind":"read","tool":"Read","selfTokens":109,"reads":1,"trips":106,"billed":4178,"perRead":4178,"share":0.0003014828994969122},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\log-request.json","label":".scratch/report-redesign/log-request.json","kind":"write","tool":"Write","selfTokens":807,"reads":1,"trips":46,"billed":3935,"perRead":3935,"share":0.00028393206101529875},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop3-meta.png","label":".scratch/report-redesign/crop3-meta.png","kind":"read","tool":"Read","selfTokens":108,"reads":1,"trips":102,"billed":3900,"perRead":3900,"share":0.0002814223591855067},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop3-375-charts.png","label":".scratch/report-redesign/crop3-375-charts.png","kind":"read","tool":"Read","selfTokens":110,"reads":1,"trips":100,"billed":3848,"perRead":3848,"share":0.00027768428419916696},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop4-375-markline.png","label":".scratch/report-redesign/crop4-375-markline.png","kind":"read","tool":"Read","selfTokens":110,"reads":1,"trips":90,"billed":3239,"perRead":3239,"share":0.00023375793696450486},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop4-kpi.png","label":".scratch/report-redesign/crop4-kpi.png","kind":"read","tool":"Read","selfTokens":110,"reads":1,"trips":90,"billed":3239,"perRead":3239,"share":0.0002337579369645049},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\pitfall-request.json","label":".scratch/report-redesign/pitfall-request.json","kind":"write","tool":"Write","selfTokens":632,"reads":1,"trips":46,"billed":3081,"perRead":3081,"share":0.0002223606723192922},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop5-375-markline.png","label":".scratch/report-redesign/crop5-375-markline.png","kind":"read","tool":"Read","selfTokens":111,"reads":1,"trips":84,"billed":2898,"perRead":2898,"share":0.0002091467639484186},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\crop5-combined.png","label":".scratch/report-redesign/crop5-combined.png","kind":"read","tool":"Read","selfTokens":109,"reads":1,"trips":78,"billed":2481,"perRead":2481,"share":0.00017900003363867107},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\baseline-1280-viewport.png","label":".scratch/report-redesign/baseline-1280-viewport.png","kind":"read","tool":"Read","selfTokens":112,"reads":1,"trips":22,"billed":1409,"perRead":1409,"share":0.0001016384089895741},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\report-redesign\\baseline-1280-full.png","label":".scratch/report-redesign/baseline-1280-full.png","kind":"read","tool":"Read","selfTokens":111,"reads":1,"trips":20,"billed":1269,"perRead":1269,"share":0.00009156244920933256}],"byAttr":[{"attr":"tool_result|Read","tokens":3197194,"share":0.230709381106216},{"attr":"attachment","tokens":3088922,"share":0.22289644901741526},{"attr":"system","tokens":2957334,"share":0.21340108479501738},{"attr":"assistant_thinking","tokens":1424545,"share":0.10279509007773845},{"attr":"tool_result|Bash","tokens":834697,"share":0.06023172830195326},{"attr":"tool_use|Edit","tokens":652203,"share":0.04706292417705583},{"attr":"user_input","tokens":609180,"share":0.043958428672809864},{"attr":"compact_summary","tokens":483614,"share":0.034897557354280156},{"attr":"tool_use|Bash","tokens":324913,"share":0.023445718750946528},{"attr":"tool_result|Glob","tokens":62640,"share":0.004520072415162343},{"attr":"tool_result|Edit","tokens":55275,"share":0.003988632309935228},{"attr":"assistant_text","tokens":35795,"share":0.0025829457367479063},{"attr":"tool_use|Read","tokens":34342,"share":0.002478142614639456},{"attr":"tool_use|Write","tokens":27035,"share":0.001950813531393399},{"attr":"tool_result|Grep","tokens":16944,"share":0.0012226942712144345},{"attr":"tool_result|mcp_get","tokens":13760,"share":0.0009929107389774765},{"attr":"tool_use|TaskCreate","tokens":11577,"share":0.0008354086110942909},{"attr":"tool_result|mcp_call","tokens":5843,"share":0.0004216227385176426},{"attr":"tool_use|mcp_call","tokens":5488,"share":0.0003959941676141174},{"attr":"tool_use|Grep","tokens":5120,"share":0.0003694251678697846},{"attr":"tool_result|TaskCreate","tokens":3059,"share":0.00022071875236298009},{"attr":"tool_use|Skill","tokens":2385,"share":0.00017210219515308094},{"attr":"tool_use|TaskUpdate","tokens":1986,"share":0.00014329473571591834},{"attr":"tool_result|TaskUpdate","tokens":1324,"share":0.00009552982381061226},{"attr":"tool_result|Write","tokens":1295,"share":0.00009348133071979684},{"attr":"tool_use|mcp_get","tokens":983,"share":0.00007092219564124834},{"attr":"tool_use|Glob","tokens":475,"share":0.00003424297284213896},{"attr":"tool_result|Skill","tokens":175,"share":0.00001265457317302065}],"byRequest":[{"index":1,"time":"21:09","ratio":0.164805,"inputTokens":32961,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.268,"originalCredits":11.342,"afterCompact":false},{"index":2,"time":"21:09","ratio":0.19662,"inputTokens":39324,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.365,"originalCredits":6.826,"afterCompact":false},{"index":3,"time":"21:09","ratio":0.30595,"inputTokens":61190,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.123,"originalCredits":10.616,"afterCompact":false},{"index":4,"time":"21:10","ratio":0.31866,"inputTokens":63732,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.887,"originalCredits":9.433,"afterCompact":false},{"index":5,"time":"21:10","ratio":0.33779,"inputTokens":67558,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.977,"originalCredits":4.883,"afterCompact":false},{"index":6,"time":"21:11","ratio":0.372085,"inputTokens":74417,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.951,"originalCredits":4.754,"afterCompact":false},{"index":7,"time":"21:11","ratio":0.420465,"inputTokens":84093,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.153,"originalCredits":5.764,"afterCompact":false},{"index":8,"time":"21:11","ratio":0.4244,"inputTokens":84880,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.563,"originalCredits":2.816,"afterCompact":false},{"index":9,"time":"21:11","ratio":0.441595,"inputTokens":88319,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.794,"originalCredits":3.969,"afterCompact":false},{"index":10,"time":"21:12","ratio":0.454405,"inputTokens":90881,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.672,"originalCredits":3.358,"afterCompact":false},{"index":11,"time":"21:12","ratio":0.515535,"inputTokens":103107,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.443,"originalCredits":7.214,"afterCompact":false},{"index":12,"time":"21:12","ratio":0.524035,"inputTokens":104807,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.735,"originalCredits":3.677,"afterCompact":false},{"index":13,"time":"21:12","ratio":0.52868,"inputTokens":105736,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.647,"originalCredits":3.234,"afterCompact":false},{"index":14,"time":"21:13","ratio":0.530605,"inputTokens":106121,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.637,"originalCredits":3.184,"afterCompact":false},{"index":15,"time":"21:13","ratio":0.533075,"inputTokens":106615,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.718,"originalCredits":3.591,"afterCompact":false},{"index":16,"time":"21:13","ratio":0.5408,"inputTokens":108160,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.713,"originalCredits":3.563,"afterCompact":false},{"index":17,"time":"21:13","ratio":0.54255,"inputTokens":108510,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.637,"originalCredits":3.185,"afterCompact":false},{"index":18,"time":"21:14","ratio":0.546525,"inputTokens":109305,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.72,"originalCredits":3.6,"afterCompact":false},{"index":19,"time":"21:14","ratio":0.549615,"inputTokens":109923,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.089,"originalCredits":5.445,"afterCompact":false},{"index":20,"time":"21:15","ratio":0.56442,"inputTokens":112884,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.807,"originalCredits":4.035,"afterCompact":false},{"index":21,"time":"21:15","ratio":0.565625,"inputTokens":113125,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.672,"originalCredits":3.362,"afterCompact":false},{"index":22,"time":"21:15","ratio":0.568135,"inputTokens":113627,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.698,"originalCredits":3.492,"afterCompact":false},{"index":23,"time":"21:16","ratio":0.57118,"inputTokens":114236,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.76,"originalCredits":3.798,"afterCompact":false},{"index":24,"time":"21:16","ratio":0.575,"inputTokens":115000,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.686,"originalCredits":3.429,"afterCompact":false},{"index":25,"time":"21:16","ratio":0.56754,"inputTokens":113508,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.278,"originalCredits":31.392,"afterCompact":false},{"index":26,"time":"21:16","ratio":0.583305,"inputTokens":116661,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.811,"originalCredits":39.056,"afterCompact":false},{"index":27,"time":"21:18","ratio":0.587555,"inputTokens":117511,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.406,"originalCredits":7.031,"afterCompact":false},{"index":28,"time":"21:18","ratio":0.611515,"inputTokens":122303,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.011,"originalCredits":5.055,"afterCompact":false},{"index":29,"time":"21:19","ratio":0.61389,"inputTokens":122778,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.716,"originalCredits":3.578,"afterCompact":false},{"index":30,"time":"21:19","ratio":0.62121,"inputTokens":124242,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.053,"originalCredits":5.267,"afterCompact":false},{"index":31,"time":"21:20","ratio":0.63405,"inputTokens":126810,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.849,"originalCredits":4.247,"afterCompact":false},{"index":32,"time":"21:20","ratio":0.643015,"inputTokens":128603,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.813,"originalCredits":4.064,"afterCompact":false},{"index":33,"time":"21:23","ratio":0.655885,"inputTokens":131177,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.461,"originalCredits":12.305,"afterCompact":false},{"index":34,"time":"21:23","ratio":0.71062,"inputTokens":142124,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.478,"originalCredits":7.388,"afterCompact":false},{"index":35,"time":"21:27","ratio":0.718575,"inputTokens":143715,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.795,"originalCredits":18.974,"afterCompact":false},{"index":36,"time":"21:28","ratio":0.81036,"inputTokens":162072,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.818,"originalCredits":14.092,"afterCompact":false},{"index":37,"time":"21:31","ratio":0.253035,"inputTokens":50607,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.423,"originalCredits":17.115,"afterCompact":true},{"index":38,"time":"21:31","ratio":0.26645,"inputTokens":53290,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.472,"originalCredits":2.362,"afterCompact":false},{"index":39,"time":"21:31","ratio":0.29493,"inputTokens":58986,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.677,"originalCredits":3.386,"afterCompact":false},{"index":40,"time":"21:31","ratio":0.32053,"inputTokens":64106,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.678,"originalCredits":3.391,"afterCompact":false},{"index":41,"time":"21:31","ratio":0.35319,"inputTokens":70638,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.801,"originalCredits":4.003,"afterCompact":false},{"index":42,"time":"21:32","ratio":0.377945,"inputTokens":75589,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.802,"originalCredits":4.01,"afterCompact":false},{"index":43,"time":"21:32","ratio":0.39285,"inputTokens":78570,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.639,"originalCredits":3.194,"afterCompact":false},{"index":44,"time":"21:33","ratio":0.399005,"inputTokens":79801,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.353,"originalCredits":6.767,"afterCompact":false},{"index":45,"time":"21:34","ratio":0.427785,"inputTokens":85557,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.146,"originalCredits":5.732,"afterCompact":false},{"index":46,"time":"21:34","ratio":0.43851,"inputTokens":87702,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.763,"originalCredits":3.814,"afterCompact":false},{"index":47,"time":"21:35","ratio":0.452925,"inputTokens":90585,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.823,"originalCredits":24.116,"afterCompact":false},{"index":48,"time":"21:35","ratio":0.44727,"inputTokens":89454,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.666,"originalCredits":3.329,"afterCompact":false},{"index":49,"time":"21:35","ratio":0.450175,"inputTokens":90035,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.624,"originalCredits":3.122,"afterCompact":false},{"index":50,"time":"21:35","ratio":0.454955,"inputTokens":90991,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.582,"originalCredits":2.908,"afterCompact":false},{"index":51,"time":"21:35","ratio":0.456765,"inputTokens":91353,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.581,"originalCredits":2.904,"afterCompact":false},{"index":52,"time":"21:36","ratio":0.459185,"inputTokens":91837,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.598,"originalCredits":2.988,"afterCompact":false},{"index":53,"time":"21:36","ratio":0.461995,"inputTokens":92399,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.696,"originalCredits":3.478,"afterCompact":false},{"index":54,"time":"21:36","ratio":0.46762,"inputTokens":93524,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.7,"originalCredits":3.499,"afterCompact":false},{"index":55,"time":"21:36","ratio":0.472985,"inputTokens":94597,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.685,"originalCredits":3.425,"afterCompact":false},{"index":56,"time":"21:37","ratio":0.47708,"inputTokens":95416,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.577,"originalCredits":2.887,"afterCompact":false},{"index":57,"time":"21:37","ratio":0.478565,"inputTokens":95713,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.608,"originalCredits":3.039,"afterCompact":false},{"index":58,"time":"21:37","ratio":0.48123,"inputTokens":96246,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.661,"originalCredits":3.305,"afterCompact":false},{"index":59,"time":"21:37","ratio":0.48519,"inputTokens":97038,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.597,"originalCredits":2.983,"afterCompact":false},{"index":60,"time":"21:37","ratio":0.48627,"inputTokens":97254,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.552,"originalCredits":2.759,"afterCompact":false},{"index":61,"time":"21:37","ratio":0.487025,"inputTokens":97405,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.551,"originalCredits":2.753,"afterCompact":false},{"index":62,"time":"21:38","ratio":0.48874,"inputTokens":97748,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.562,"originalCredits":2.81,"afterCompact":false},{"index":63,"time":"21:38","ratio":0.48949,"inputTokens":97898,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.563,"originalCredits":2.816,"afterCompact":false},{"index":64,"time":"21:39","ratio":0.490545,"inputTokens":98109,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.569,"originalCredits":2.847,"afterCompact":false},{"index":65,"time":"21:39","ratio":0.500955,"inputTokens":100191,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.493,"originalCredits":17.464,"afterCompact":false},{"index":66,"time":"21:39","ratio":0.49308,"inputTokens":98616,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.607,"originalCredits":3.036,"afterCompact":false},{"index":67,"time":"21:40","ratio":0.503875,"inputTokens":100775,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.628,"originalCredits":3.141,"afterCompact":false},{"index":68,"time":"21:40","ratio":0.496665,"inputTokens":99333,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.599,"originalCredits":2.994,"afterCompact":false},{"index":69,"time":"21:40","ratio":0.498265,"inputTokens":99653,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.585,"originalCredits":2.927,"afterCompact":false},{"index":70,"time":"21:40","ratio":0.505865,"inputTokens":101173,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.802,"originalCredits":34.009,"afterCompact":false},{"index":71,"time":"21:40","ratio":0.511145,"inputTokens":102229,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.697,"originalCredits":3.485,"afterCompact":false},{"index":72,"time":"21:41","ratio":0.513975,"inputTokens":102795,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.591,"originalCredits":2.957,"afterCompact":false},{"index":73,"time":"21:42","ratio":0.52701,"inputTokens":105402,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.011,"originalCredits":30.053,"afterCompact":false},{"index":74,"time":"21:42","ratio":0.528295,"inputTokens":105659,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.998,"originalCredits":4.988,"afterCompact":false},{"index":75,"time":"21:43","ratio":0.549125,"inputTokens":109825,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.038,"originalCredits":5.191,"afterCompact":false},{"index":76,"time":"21:43","ratio":0.55013,"inputTokens":110026,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.009,"originalCredits":5.045,"afterCompact":false},{"index":77,"time":"21:43","ratio":0.556195,"inputTokens":111239,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.732,"originalCredits":3.66,"afterCompact":false},{"index":78,"time":"21:43","ratio":0.56749,"inputTokens":113498,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.867,"originalCredits":4.334,"afterCompact":false},{"index":79,"time":"21:44","ratio":0.561105,"inputTokens":112221,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.718,"originalCredits":3.592,"afterCompact":false},{"index":80,"time":"21:44","ratio":0.563085,"inputTokens":112617,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.788,"originalCredits":3.939,"afterCompact":false},{"index":81,"time":"21:44","ratio":0.56859,"inputTokens":113718,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.714,"originalCredits":3.571,"afterCompact":false},{"index":82,"time":"21:45","ratio":0.57699,"inputTokens":115398,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.879,"originalCredits":4.395,"afterCompact":false},{"index":83,"time":"21:45","ratio":0.584325,"inputTokens":116865,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.928,"originalCredits":4.641,"afterCompact":false},{"index":84,"time":"21:45","ratio":0.591235,"inputTokens":118247,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.748,"originalCredits":3.739,"afterCompact":false},{"index":85,"time":"21:46","ratio":0.59542,"inputTokens":119084,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.765,"originalCredits":3.826,"afterCompact":false},{"index":86,"time":"21:46","ratio":0.60754,"inputTokens":121508,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.152,"originalCredits":5.76,"afterCompact":false},{"index":87,"time":"21:46","ratio":0.60328,"inputTokens":120656,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.794,"originalCredits":3.97,"afterCompact":false},{"index":88,"time":"21:46","ratio":0.606525,"inputTokens":121305,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.763,"originalCredits":3.814,"afterCompact":false},{"index":89,"time":"21:47","ratio":0.61981,"inputTokens":123962,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.913,"originalCredits":4.563,"afterCompact":false},{"index":90,"time":"21:47","ratio":0.61411,"inputTokens":122822,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.756,"originalCredits":3.782,"afterCompact":false},{"index":91,"time":"21:47","ratio":0.62734,"inputTokens":125468,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.783,"originalCredits":3.916,"afterCompact":false},{"index":92,"time":"21:47","ratio":0.62046,"inputTokens":124092,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.882,"originalCredits":4.409,"afterCompact":false},{"index":93,"time":"21:47","ratio":0.62614,"inputTokens":125228,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.797,"originalCredits":3.985,"afterCompact":false},{"index":94,"time":"21:48","ratio":0.62808,"inputTokens":125616,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.883,"originalCredits":4.415,"afterCompact":false},{"index":95,"time":"21:49","ratio":0.63453,"inputTokens":126906,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.846,"originalCredits":4.231,"afterCompact":false},{"index":96,"time":"21:49","ratio":0.637805,"inputTokens":127561,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.737,"originalCredits":3.687,"afterCompact":false},{"index":97,"time":"21:49","ratio":0.64117,"inputTokens":128234,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.028,"originalCredits":5.14,"afterCompact":false},{"index":98,"time":"21:50","ratio":0.651,"inputTokens":130200,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.871,"originalCredits":4.356,"afterCompact":false},{"index":99,"time":"21:50","ratio":0.652925,"inputTokens":130585,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.729,"originalCredits":3.646,"afterCompact":false},{"index":100,"time":"21:50","ratio":0.654405,"inputTokens":130881,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.803,"originalCredits":4.017,"afterCompact":false},{"index":101,"time":"21:51","ratio":0.66739,"inputTokens":133478,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.236,"originalCredits":6.178,"afterCompact":false},{"index":102,"time":"21:51","ratio":0.659375,"inputTokens":131875,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.773,"originalCredits":3.864,"afterCompact":false},{"index":103,"time":"21:51","ratio":0.6625,"inputTokens":132500,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.885,"originalCredits":4.423,"afterCompact":false},{"index":104,"time":"21:51","ratio":0.66738,"inputTokens":133476,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.846,"originalCredits":4.232,"afterCompact":false},{"index":105,"time":"21:52","ratio":0.670015,"inputTokens":134003,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.762,"originalCredits":3.812,"afterCompact":false},{"index":106,"time":"21:52","ratio":0.6719,"inputTokens":134380,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.77,"originalCredits":3.848,"afterCompact":false},{"index":107,"time":"21:52","ratio":0.67379,"inputTokens":134758,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.76,"originalCredits":3.801,"afterCompact":false},{"index":108,"time":"21:52","ratio":0.688155,"inputTokens":137631,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.027,"originalCredits":5.135,"afterCompact":false},{"index":109,"time":"21:52","ratio":0.69635,"inputTokens":139270,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.91,"originalCredits":4.549,"afterCompact":false},{"index":110,"time":"21:53","ratio":0.691425,"inputTokens":138285,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.007,"originalCredits":5.034,"afterCompact":false},{"index":111,"time":"21:53","ratio":0.693425,"inputTokens":138685,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.788,"originalCredits":3.94,"afterCompact":false},{"index":112,"time":"21:53","ratio":0.69524,"inputTokens":139048,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.791,"originalCredits":3.957,"afterCompact":false},{"index":113,"time":"21:54","ratio":0.69851,"inputTokens":139702,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.906,"originalCredits":4.53,"afterCompact":false},{"index":114,"time":"21:54","ratio":0.70428,"inputTokens":140856,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.838,"originalCredits":4.191,"afterCompact":false},{"index":115,"time":"21:54","ratio":0.714965,"inputTokens":142993,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.186,"originalCredits":5.932,"afterCompact":false},{"index":116,"time":"21:54","ratio":0.715545,"inputTokens":143109,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.919,"originalCredits":4.593,"afterCompact":false},{"index":117,"time":"21:55","ratio":0.71645,"inputTokens":143290,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.788,"originalCredits":3.939,"afterCompact":false},{"index":118,"time":"21:55","ratio":0.731265,"inputTokens":146253,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.237,"originalCredits":6.186,"afterCompact":false},{"index":119,"time":"21:55","ratio":0.73071,"inputTokens":146142,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.979,"originalCredits":4.895,"afterCompact":false},{"index":120,"time":"21:55","ratio":0.73233,"inputTokens":146466,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.848,"originalCredits":4.241,"afterCompact":false},{"index":121,"time":"21:56","ratio":0.733875,"inputTokens":146775,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.922,"originalCredits":4.61,"afterCompact":false},{"index":122,"time":"21:58","ratio":0.142878,"inputTokens":28576,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.208,"originalCredits":3.208,"afterCompact":false},{"index":123,"time":"21:58","ratio":0.144479,"inputTokens":28896,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.159,"originalCredits":0.159,"afterCompact":false},{"index":124,"time":"21:58","ratio":0.146716,"inputTokens":29343,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.165,"originalCredits":0.165,"afterCompact":false},{"index":125,"time":"21:58","ratio":0.14756,"inputTokens":29512,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.121,"originalCredits":0.121,"afterCompact":false},{"index":126,"time":"21:58","ratio":0.148144,"inputTokens":29629,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.092,"originalCredits":0.092,"afterCompact":false},{"index":127,"time":"21:58","ratio":0.148427,"inputTokens":29685,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.083,"originalCredits":0.083,"afterCompact":false},{"index":128,"time":"21:59","ratio":0.152157,"inputTokens":30431,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.19,"originalCredits":0.19,"afterCompact":false},{"index":129,"time":"21:59","ratio":0.152743,"inputTokens":30549,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.09,"originalCredits":0.09,"afterCompact":false},{"index":130,"time":"21:59","ratio":0.152963,"inputTokens":30593,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.085,"originalCredits":0.085,"afterCompact":false},{"index":131,"time":"21:59","ratio":0.153163,"inputTokens":30633,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.103,"originalCredits":0.103,"afterCompact":false},{"index":132,"time":"21:59","ratio":0.153679,"inputTokens":30736,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.11,"originalCredits":0.11,"afterCompact":false},{"index":133,"time":"21:59","ratio":0.1541,"inputTokens":30820,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.094,"originalCredits":0.094,"afterCompact":false},{"index":134,"time":"21:59","ratio":0.1546,"inputTokens":30920,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.09,"originalCredits":0.09,"afterCompact":false},{"index":135,"time":"21:59","ratio":0.154812,"inputTokens":30962,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.078,"originalCredits":0.078,"afterCompact":false},{"index":136,"time":"22:00","ratio":0.15488,"inputTokens":30976,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.136,"originalCredits":0.136,"afterCompact":false},{"index":137,"time":"22:00","ratio":0.155879,"inputTokens":31176,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.147,"originalCredits":0.147,"afterCompact":false},{"index":138,"time":"22:00","ratio":0.156696,"inputTokens":31339,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.083,"originalCredits":0.083,"afterCompact":false},{"index":139,"time":"22:00","ratio":0.156826,"inputTokens":31365,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.09,"originalCredits":0.09,"afterCompact":false},{"index":140,"time":"22:00","ratio":0.157166,"inputTokens":31433,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.1,"originalCredits":0.1,"afterCompact":false},{"index":141,"time":"22:00","ratio":0.15751,"inputTokens":31502,"outputTokens":null,"usageSource":"transcript-ratio","credits":0.084,"originalCredits":0.084,"afterCompact":false}],"identity":{"sumAttributed":13858102,"billedInputTokens":13858102,"absDiff":0,"ok":true},"pluginVersion":"2.7.4","selfCmd":"\"C:\\Users\\williamzeng\\.qoder-cn\\plugins\\cache\\qoder-marketplace\\qoder-credits-inspector\\2.7.4\\bin\\credits-inspector.cmd\" cli","linkHealth":{"matched":0,"requests":141,"coverage":0,"usageSource":"transcript-ratio","breakdown":{"proxy":0,"transcriptTokens":0,"transcriptRatio":141},"logRecords":0,"lastRecordAt":null,"recentRequests":0,"proxyErrors":null,"clientAbort":null,"clientAbortMaxMs":null,"upstreamRejected":null,"aborted":null,"truncated":null,"noUsage":null,"slowestMs":null,"supersededFailure":null},"subagents":{"scanned":false,"dir":null,"probedPaths":["C:\\Users\\williamzeng\\.qoder-cn\\projects\\D--workspace-claudecode-test-moblie-xn\\3820559f-6551-445a-b26c-06d4ef5235cc\\subagents","C:\\Users\\williamzeng\\.qoder-cn\\projects\\3820559f-6551-445a-b26c-06d4ef5235cc\\subagents"],"reason":"no-dir","count":0,"items":[],"totals":{"roundTrips":0,"billedInputTokens":0,"credits":0,"originalCredits":0},"combined":{"roundTrips":141,"billedInputTokens":13858102,"credits":147.571,"originalCredits":716.631}},"manual":null,"artifacts":{"report":"report.json","canvas":"优化一下这个测试报告的展示__3820559f.canvas.tsx"}} as unknown as Report;

function human(n: number): string {
  if (!isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (abs >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (abs >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(Math.round(n));
}

function pct(x: number): string {
  return (x * 100).toFixed(1) + "%";
}

// —— 可用性口径：把 report.availability 翻成人话，并决定某个数字该显示值、「≈」还是「—」——
const AVAIL_LABEL: Record<string, string> = {
  measured: "实测",
  derived: "推导",
  fallback: "回退",
  manual: "手工",
  unavailable: "不可用",
};

const SOURCE_LABEL: Record<string, string> = {
  "desktop-rich": "桌面端富转录",
  "ide-lite": "IDE 端精简转录",
  unknown: "来源未知",
};

function availOf(av: Availability | undefined, key: keyof Availability, dflt: Avail = "measured"): Avail {
  return (av?.[key] as Avail | undefined) ?? dflt;
}

/** 段标题旁的性质标注：实测不标（默认就是实测），其余标出来。 */
function availTag(av: Availability | undefined, key: keyof Availability, dflt: Avail = "measured"): string {
  const v = availOf(av, key, dflt);
  return v === "measured" ? "" : `（${AVAIL_LABEL[v]}）`;
}

/** 不可用的量显示「—」而不是 0：IDE 端的 0 是「读不到」，不是「没发生」。 */
function orDash(
  v: number,
  av: Availability | undefined,
  key: keyof Availability,
  fmt: (n: number) => string = String
): string {
  return availOf(av, key) === "unavailable" ? "—" : fmt(v);
}

function kindLabel(kind: string): string {
  switch (kind) {
    case "read":
      return "读取";
    case "write":
      return "写入";
    case "search":
      return "搜索";
    case "shell":
      return "命令";
    default:
      return "其他";
  }
}

function shortTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = (v: number) => String(v).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export default function SessionTokensReport() {
  if (!REPORT) {
    return (
      <ReportShell width="wide" ariaLabel="会话 token 消耗截析">
        <Stack gap="component">
          <H1>会话 token 消耗截析</H1>
          <Text tone="secondary">报告数据尚未注入。请在会话中触发一次 Stop 钩子，或运行 CLI 生成 report.json。</Text>
        </Stack>
      </ReportShell>
    );
  }

  const r = REPORT;
  const s = r.session;
  const c = r.context;
  const t = r.totals;
  const av = r.availability;
  const manual = r.manual ?? null;
  const sourceLabel = SOURCE_LABEL[r.source ?? "unknown"] ?? "来源未知";
  // 有没有 usage 决定整份报告是「真值/推导」还是「一律 —」。手工回填的 credits 不算有 usage，
  // 否则下面按 ratio 推导的图表会照画一堆 0。
  const hasUsage = availOf(av, "roundTrips") === "measured";
  const manualCredits = manual?.credits ?? null;

  // 报告里出现的命令一律用数据层注入的插件入口（Windows 上是自带启动器的绝对路径，免装 Node）。
  // 旧报告没有这个字段时回退原写法，不比改动前更差。
  const CLI = r.selfCmd || "node scripts/cli.mjs";

  // credits 覆盖范围：credits 与「计费输入总量」并排放在头部，读者一除就得到单价。
  // 混合会话里 credits 只来自转录路径的那几笔（实测某会话 413 笔里只有 1 笔带 credits），
  // 部分覆盖不说出来 = 把局部真值当全量展示。
  const cov = r.creditsCoverage ?? null;
  const covPartial = !!(cov && !cov.full && cov.roundTrips > 0);
  const covNote = covPartial ? ` · 仅覆盖 ${cov!.trips}/${cov!.roundTrips} 笔往返（占计费输入 ${pct(cov!.tokenShare)}）` : "";

  // 缓存命中：代理记录里一直带着 cachedTokens，此前采集了却从不呈现。
  const cachedMeasured = availOf(av, "cachedTokens") === "measured";
  const cachedText = cachedMeasured
    ? `输入 ${human(t.billedInputTokens)}，其中缓存命中 ${human(t.cachedTokens ?? 0)}（${pct(t.cachedShare ?? 0)}，${t.cachedTrips ?? 0} 笔往返带缓存）——供应商对重复叠加的前缀打折，故按 token 数的节省大于按计费的节省。`
    : "";

  // 代理告警只在「失败记录仍然成立」时才报：status.json 只写不清，陈旧失败会把用户推去改
  // 本来正确的 Base URL，越修越坏；而同一份报告里的 lastRecordAt / matched 是它在跑的硬证据。
  const proxyAlarm = r.proxy?.status && !r.proxy.statusSuperseded ? r.proxy.status : null;
  const proxyAlive = !proxyAlarm && (r.proxy?.logRecords ?? 0) > 0;

  // 官方 UI 一场会话扣费 = 主链 + 子代理，故有子代理时 headline 必须给 combined，否则比 UI 少一截
  const creditScope =
    r.subagents && r.subagents.count > 0
      ? {
          credits: r.subagents.combined.credits,
          note: `主链 ${t.credits} + 子代理 ${r.subagents.totals.credits} · 原始 ${r.subagents.combined.originalCredits}`,
        }
      : { credits: t.credits, note: `原始 ${t.originalCredits}（实测）` };

  const headline: MetricItem[] = [
    {
      label: "计费输入总量",
      value: hasUsage ? human(t.billedInputTokens) : "—",
      description: hasUsage
        ? availOf(av, "tokens") === "measured"
          ? `Σ prompt_tokens（实测真值）${covPartial ? ` · 覆盖全部 ${cov!.roundTrips} 笔往返` : ""}`
          : `Σ 上下文 × 往返${availTag(av, "tokens", "derived")}${covPartial ? ` · 覆盖全部 ${cov!.roundTrips} 笔往返` : ""}`
        : "转录无 usage",
    },
    {
      label: "当前上下文",
      value: hasUsage ? human(t.netContextTokens) : "—",
      description: hasUsage
        ? `峰值 ${pct(c.peakContextRatio)}${s.compactions ? "（压缩后起算）" : ""}`
        : "转录无 usage",
    },
    {
      label: "重发放大",
      value: hasUsage ? `${t.amplification}×` : "—",
      description: `往返 ${hasUsage ? `${s.roundTrips} 次` : "—"}`,
    },
    {
      label: "Credits",
      // 代理路径（自定义模型）token 是实测真值但 credits 无来源：hasUsage 为真也要显示「—」，
      // 否则 t.credits=0 会被读成「这次没花钱」。
      value:
        manualCredits != null
          ? `${manualCredits}`
          : hasUsage && availOf(av, "credits") !== "unavailable"
            ? `${creditScope.credits}`
            : "—",
      description:
        manualCredits != null
          ? `官方 UI 手工录入 · 本地 ${creditScope.credits}`
          : hasUsage && availOf(av, "credits") !== "unavailable"
            ? `${creditScope.note}${covNote}`
            : r.usageSource === "proxy" || r.usageSource === "transcript-tokens" || r.usageSource === "mixed"
              ? "自定义模型（BYOK）不经 Qoder 计费网关，无 credits 真值"
              : hasUsage
                ? "转录带 usage 但没有 credits 字段，本地无计费真值"
                : "本地不可用，见下方告警",
    },
  ];

  const pieData = r.byCategory.map((x) => ({ label: x.label, value: x.tokens }));

  // 系统提示词是报告里少数「用户能直接动」的一项：它每轮被完整重发，总量 = 每请求规模 × 往返数，
  // 而它的大小由装了多少插件与技能决定。占比小时不必啰嗦。
  const sysCat = r.byCategory.find((x) => x.key === "system");
  const sysNote =
    hasUsage && sysCat && sysCat.share >= 0.1
      ? ` 系统提示词占 ${pct(sysCat.share)}（${human(c.systemPromptTokens)}/请求 × ${s.roundTrips} 次往返 = ${human(sysCat.tokens)}）：它每轮都被完整重发，大小由你装了多少插件与技能决定，精简技能能直接压低这一项——本插件自己的技能描述也常驻在里面（约 170 token）。`
      : "";

  const tools = r.byTool.slice(0, 8);
  const toolCategories = tools.map((x) => x.tool);
  const toolSeries = [{ name: "重发 tokens", data: tools.map((x) => x.tokens) }];
  // 「单次」= 平均每次调用带来的重发 token。总量榜会埋掉次数少但每次极贵的工具：
  // 实测 Read 只 29 次却吃 335 万，单次是 Edit 的 2.6 倍。
  const toolRows = tools.map((x) => [
    x.tool,
    human(x.tokens),
    pct(x.share),
    String(x.calls),
    x.perCall == null ? "—" : human(x.perCall),
  ]);

  const files = r.byFile.slice(0, 20);
  const fileRows = files.map((f) => [
    f.label,
    kindLabel(f.kind),
    human(f.billed),
    pct(f.share),
    f.perRead == null ? "—" : human(f.perRead),
    String(f.trips),
    String(f.reads),
  ]);

  const byReq = r.byRequest ?? [];
  const reqLabels = byReq.map((x, i) => x.time || `#${x.index ?? i + 1}`);
  const reqInputs = byReq.map((x) => x.inputTokens);
  const reqCredits = byReq.map((x) => x.credits);
  // credits 只在覆盖全部往返时才画曲线：部分覆盖（BYOK 混合会话实测 413 笔里 1 笔有 credits）
  // 画出来是一地零，既读不出形状，还会暗示「其余往返没花钱」。
  const showCreditsChart = hasUsage && !covPartial && availOf(av, "credits") !== "unavailable";

  // 按类别下钻：类别小计行（accent/neutral）+ 其工具/文件明细行（default），用 rowTone 分组着色。
  const catDetail = r.byCategoryDetail ?? [];
  const detailRows: string[][] = [];
  const detailTones: ("accent" | "neutral" | "default")[] = [];
  for (const cc of catDetail) {
    const hasKids = cc.children.length > 0;
    detailRows.push([cc.label, "—", hasKids ? "小计" : "（整体，无工具/文件归属）", human(cc.tokens), pct(cc.share), "100%", "—"]);
    detailTones.push(hasKids ? "accent" : "neutral");
    for (const k of cc.children) {
      detailRows.push(["", k.tool || "—", k.label, human(k.tokens), pct(k.share), pct(k.catShare), String(k.trips)]);
      detailTones.push("default");
    }
  }

  // 子代理账：Agent 派发的子代理消耗不在主链里，单独一段呈现（无子代理则整段不渲染）。
  const sub = r.subagents;
  const subItems = sub?.items ?? [];
  const subRows: string[][] = [];
  const subTones: ("accent" | "default")[] = [];
  for (const a of subItems) {
    subRows.push([
      a.description || a.agentId,
      a.agentType || "—",
      String(a.roundTrips),
      human(a.billedInputTokens),
      pct(a.peakContextRatio),
      String(a.credits),
      String(a.originalCredits),
      a.error || "—",
    ]);
    subTones.push("default");
  }
  if (sub && subItems.length > 0) {
    subRows.push([
      "合计（主链 + 子代理）",
      "—",
      String(sub.combined.roundTrips),
      human(sub.combined.billedInputTokens),
      "—",
      String(sub.combined.credits),
      String(sub.combined.originalCredits),
      `主链 ${t.credits} / 子代理 ${sub.totals.credits}`,
    ]);
    subTones.push("accent");
  }

  // 压缩单笔成本：输入/摘要一律取数据层归一后的生效值（有代理实测就是实测，否则是客户端自估），
  // 并用「口径」列把两者分开——混着显示会让自估值被当成实测。
  const ccost = r.compactionCost;
  const ccItems = ccost?.items ?? [];
  const compactRows: string[][] = ccItems.map((e) => [
    `#${e.index}`,
    shortTime(e.at),
    e.trigger || "—",
    e.effectiveInputTokens == null ? "—" : human(e.effectiveInputTokens),
    e.effectiveOutputTokens == null ? "—" : human(e.effectiveOutputTokens),
    e.nextInputTokens == null ? "—" : human(e.nextInputTokens),
    e.savedTokens == null ? "—" : human(e.savedTokens),
    e.proxy && e.proxy.ms != null ? `${Math.round(e.proxy.ms / 1000)}s` : "—",
    e.proxy ? "实测" : "自估",
  ]);

  // IDE 端仅剩的真值：工具调用次数与文件读取次数（不依赖 usage，两种转录都写 tool_use 块）。
  const residueRows: string[][] = [];
  if (!hasUsage) {
    for (const x of r.byTool.filter((v) => v.calls > 0).sort((a, b) => b.calls - a.calls).slice(0, 15)) {
      residueRows.push([x.tool, "工具", String(x.calls), "—", "—"]);
    }
    for (const f of r.byFile.filter((v) => v.reads > 0).sort((a, b) => b.reads - a.reads).slice(0, 15)) {
      residueRows.push([f.label, kindLabel(f.kind), "—", String(f.reads), String(f.trips)]);
    }
  }

  // A1 三值：一次带 usage 的往返都没有时 0 <= max(2,0) 恒成立，会把「没数据」判成「校验通过」，
  // 故 breakdown.mjs 在 reqCount===0 时给 null；这里必须显示「不适用」而不是绿色通过。
  const identityText =
    r.identity.ok == null
      ? "恒等式 A1 不适用（本转录没有一次带 usage 的往返）。"
      : r.identity.ok
        ? `归因覆盖 ${pct(t.coverage)}${availTag(av, "categoryShare", "derived")}，恒等式 A1 通过（|Δ|=${r.identity.absDiff}）。`
        : `归因覆盖 ${pct(t.coverage)}，恒等式 A1 未通过（|Δ|=${r.identity.absDiff}）。`;
  // 窗口读不到时是静默回退的 200000，而所有 token 数字都乘它 —— 必须显式标 ≈ 与来源。
  const cwIsFallback = availOf(av, "contextWindow") === "fallback";
  const cwText = cwIsFallback ? `≈${human(c.contextWindow)}（回退值）` : human(c.contextWindow);
  // 当前占用头条：以最新上下文（currentContextTokens）为准；段内单调递增 ⇒ 旧版峰值与当前恒等，故合并为一条。
  const curCtx = c.currentContextTokens ?? c.peakContextTokens;
  const netAdv = c.netUserAdvice || c.peakUserAdvice || c.peakAdvice || null;
  const limitSrcLabel =
    c.userContextLimitSource === "manual" ? "手工"
    : c.userContextLimitSource === "config" ? "配置"
    : c.userContextLimitSource === "derived" ? "实测反推"
    : "默认";
  // 阈值来源非 manual/config/derived ⇒ 用的是内置兜底 200K，不是用户在 Qoder 设的真值，需显式提示如何改。
  const limitIsDefault = c.userContextLimitSource !== "manual" && c.userContextLimitSource !== "config" && c.userContextLimitSource !== "derived";
  // 上下文对比表：把旧版挤成一段小字的「界面显示 / 自动压缩实况 / 历史高点」拆成可扫读的行，无数据不占位。
  const ctxRows: string[][] = [];
  if (c.userContextLimit != null && Number.isFinite(c.contextWindow)) {
    ctxRows.push(
      c.contextWindow > c.userContextLimit
        ? ["Qoder 界面进度条", pct(c.netWindowRatio ?? c.peakContextRatio), `按模型物理窗口 ${cwText} 算，比你真实占比低约 ${(c.contextWindow / c.userContextLimit).toFixed(1)} 倍——界面显得偏空、有迷惑性，别信它`]
        : ["Qoder 界面进度条", pct(c.netWindowRatio ?? c.peakContextRatio), `按模型窗口 ${cwText} 算，与你实设上限一致，显示无偏差`],
    );
  }
  if (c.observedAutoCompactions != null && c.observedAutoCompactions > 0 && c.observedAutoTriggerTokens != null) {
    ctxRows.push(["自动压缩实况", `自动 ${c.observedAutoCompactions} 次`, `触发点在 ~${human(c.observedAutoTriggerTokens)}（窗口的 ${pct(c.autoTriggerRatio ?? 0)}）`]);
  } else if (s.compactions > 0) {
    ctxRows.push(["压缩实况", `手动 ${s.compactions} 次`, "本场未见自动压缩，均为你手动触发"]);
  }
  if (c.peakSessionNotable) {
    ctxRows.push(["压缩前历史高点", `${pct(c.peakSessionRatio ?? 0)}（${human(c.peakSessionTokens ?? 0)}）`, "本场曾达到的最高占用"]);
  }

  // 链路健康度：把 --request-log 的逐笔归因压成一行结论（明细属于排障，留在 CLI）。
  // 分两档：本会话确实走在代理链路上（proxy/mixed）才印「最近 N 笔」的失败统计与排障命令；
  // token 全来自转录的会话里，那些统计说的是别的会话，印成 warning + 命令是噪音，只留覆盖率与最近记录时间。
  // 纯官方模型用户从没配过代理，整行不渲染。
  const lhRaw = r.linkHealth ?? null;
  const lh = lhRaw && (r.proxy?.configured || lhRaw.matched > 0) ? lhRaw : null;
  const lhOnPath = !!lh && (lh.matched > 0 || lh.usageSource === "proxy" || lh.usageSource === "mixed");
  const lhErrors = lh ? lh.proxyErrors ?? 0 : 0;
  const lhBad = lhOnPath && lhErrors > 0;
  const lhTone: "info" | "warning" = lhBad ? "warning" : "info";
  // 三档拆分一行说清：代理实测 / 转录 input_tokens / 转录 ratio×window 各多少笔。
  // 旧报告（v3）无 breakdown 字段时退回到只报 matched。
  const lhBd = lh?.breakdown ?? null;
  const lhBdText = lhBd
    ? `拆分：代理 ${lhBd.proxy} 笔 · 转录 input_tokens ${lhBd.transcriptTokens} 笔 · 转录 ratio×窗口 ${lhBd.transcriptRatio} 笔`
    : "";
  const lhSrcNote = !lh
    ? ""
    : lh.usageSource === "proxy"
      ? "：全部为供应商实测"
      : lh.usageSource === "transcript-tokens"
        ? "：本会话 token 全来自转录 input_tokens（BYOK，代理未在链路上）"
        : lh.usageSource === "transcript-ratio"
          ? "：本会话 token 由 ratio×窗口推导（官方模型）"
          : lh.usageSource === "mixed"
            ? "：多源混合，以下拆分列为准"
            : lh.usageSource === "transcript"
              ? "：本会话 token 全部来自转录，代理不在链路上"
              : "";
  const lhText = !lh
    ? ""
    : [
        lh.requests > 0
          ? `代理覆盖 ${lh.matched}/${lh.requests} 笔往返（${pct(lh.coverage)}）${lhSrcNote}`
          : "本会话没有带 usage 的往返，代理无从覆盖",
        lhBdText,
        lh.lastRecordAt ? `代理最近记录 ${shortTime(lh.lastRecordAt)}` : proxyAlive ? "代理有记录但无时间戳" : "代理从未记到流量",
        lhOnPath && lh.recentRequests
          ? `最近 ${lh.recentRequests} 笔：代理失败 ${lh.proxyErrors} · 上游报错 ${lh.upstreamRejected} · 客户端提前断开 ${lh.aborted} · 成功但无 usage ${lh.noUsage}${
              lh.slowestMs != null ? ` · 最慢 ${Math.round(lh.slowestMs / 1000)}s` : ""
            }`
          : lhOnPath
            ? "请求诊断日志为空（运行中的代理是旧版，或还没记到）"
            : "",
        lhBad ? `有「代理失败」= 请求没出得去或代理自己抛了，跑 ${CLI} --request-log 看归因` : "",
        !lhOnPath && lhErrors > 0 ? `代理另有 ${lhErrors} 笔失败，属于走代理的那些会话` : "",
        lh.supersededFailure
          ? `${shortTime(lh.supersededFailure.at ?? null)} 那条「拉起失败（${lh.supersededFailure.error}）」已被之后的流量推翻，无需处理`
          : "",
      ]
        .filter(Boolean)
        .join("。") + "。";

  return (
    <ReportShell width="wide" ariaLabel="会话 token 消耗截析">
      <Stack gap="sectionCompact">
        <header>
          <Stack gap="component">
            <H1>会话 token 消耗截析</H1>
            <Text tone="secondary">
              {s.model || "未知模型"}
              {s.modelSource === "manual" ? "（手工录入）" : ""} · {sourceLabel} · 会话{" "}
              {String(s.id || "").slice(0, 8)}
              {s.title ? `「${s.title}」` : ""} · {shortTime(s.startedAt)} →{" "}
              {shortTime(s.endedAt)} · 压缩{" "}
              {availOf(av, "compactions") === "unavailable" ? "—" : `${s.compactions} 次`}
              {r.usageSource ? ` · usage 来源 ${
                r.usageSource === "proxy"
                  ? "代理实测"
                  : r.usageSource === "transcript-tokens"
                    ? "转录 input_tokens"
                    : r.usageSource === "transcript-ratio"
                      ? "转录 ratio×窗口"
                      : r.usageSource === "mixed"
                        ? "多源混合"
                        : "转录"
              }` : ""}
              {r.pluginVersion ? ` · v${r.pluginVersion}` : ""} · schema v{r.schemaVersion}
            </Text>
            <MetricsGrid variant="header" columns={4} items={headline} />
          </Stack>
        </header>

        {!hasUsage && r.source === "desktop-rich" && (
          <Callout tone="danger" title="本报告数值不可用：自定义模型（BYOK）不经 Qoder 计费网关">
            转录是桌面端富布局，但 assistant entry 里没有 message.usage——自定义模型（如千问
            tokenplan）的响应不经 Qoder 计费网关，credits / context_usage_ratio 无来源，提供商返回的
            usage 客户端也不落盘（已实测扫过 ~/.qoder-cn、~/.qoder、~/.qoder-cli 与 %APPDATA%\QoderCN）。
            本地补救（改一个配置文件即可，免装 Node、之后全自动）：编辑 {"`~/.qoder-credits-proxy/config.json`"}，
            把 {"`upstream`"} 填成你的供应商根地址（= Base URL 去掉结尾 /v1），再把自定义模型 Base URL 的 host:port
            换成 {`127.0.0.1:${r.proxy?.port ?? 49787}`}（路径保留），新开一个会话即自动拉起代理、按 message.id
            精确 join 出实测 token（credits 仍无真值）。装了 Node 也可用 {"`--setup-proxy`"} / {"`--check-proxy`"} 一步到位。
            手工回填通道同样可用：
            {"`.qoder-credits/overrides/<sessionId>.json`"}。
          </Callout>
        )}

        {!hasUsage && r.source !== "desktop-rich" && (
          <Callout tone="danger" title="本报告数值不可用：转录不含 message.usage">
            这是 {sourceLabel}（IDE 端客户端）。它的转录只写 session_meta / user / assistant / progress 四种 entry，
            message.usage 整个字段不存在，也不落到本地任何其它文件（已实测扫过 ~/.qoder-cn、~/.qoder、
            ~/.qoder-cli 与 %APPDATA%\QoderCN）。因此 Credits、token 与各类占比一律显示「—」而不是 0 ——
            0 会被误读成「这次没花钱」。真值只有官方 UI 有：把它填进{" "}
            {"`.qoder-credits/overrides/<sessionId>.json`"} 后重跑，上方会出现「官方 UI 真值」一段并与本地并列对账。
          </Callout>
        )}

        {manual && (
          <Callout tone="success" title="官方 UI 真值（手工录入，未覆盖任何本地数字）">
            Credits {manual.credits ?? "—"} · 原价 {manual.originalCredits ?? "—"}
            {manual.model ? ` · 模型 ${manual.model}` : ""}
            {manual.durationMin != null ? ` · 时长 ${manual.durationMin} min` : ""}
            {manual.startedAt ? ` · ${shortTime(manual.startedAt)}` : ""}
            {manual.localCoverage != null
              ? ` · 本地${manual.localScope === "combined" ? "合计（主链+子代理）" : "主链"} ${manual.localCredits ?? t.credits}，覆盖 ${pct(manual.localCoverage)}`
              : " · 本地无 usage，无法对账"}
            {manual.note ? `。备注：${manual.note}` : ""}
          </Callout>
        )}

        {sub && sub.count === 0 && sub.reason && sub.reason !== "no-dir" && (
          <Callout tone="warning" title={`子代理账未汇总（${sub.reason}）`}>
            探测过的候选目录：{(sub.probedPaths ?? []).join("  |  ") || "（无）"}
          </Callout>
        )}

        {proxyAlarm && (
          <Callout tone="warning" title={`代理自动启动失败（${proxyAlarm.error}）`}>
            {proxyAlarm.error === "EADDRINUSE"
              ? `端口 ${proxyAlarm.port ?? "—"} 被占用，自定义模型将无法对话。请换一个空闲端口重启代理：${CLI} --setup-proxy --port <新端口>，并把模型 Base URL 改成新端口。`
              : `代理未就绪（${proxyAlarm.error}），自定义模型可能无法对话。请运行 ${CLI} --check-proxy 查看链路状态。`}
          </Callout>
        )}

        {r.proxy?.dormant && !proxyAlarm && (
          <Callout tone="info" title="代理长期空闲">
            代理已配置但超过 14 天没有记录到流量（可能你已改回官方模型）。如不再使用自定义模型，可运行{" "}
            {CLI} --stop-proxy 停用代理；保留也不影响官方模型。
          </Callout>
        )}

        {cwIsFallback && (
          <Callout tone="warning" title="上下文窗口为回退值 200K（未从 runtime-config / usage 反推 / ManualTruth 拿到真值）">
            本会话所有以窗口为分母的占比与「峰值建议」都可能偏大，而绝对 token 数（已改以 S 真值为底）不受影响。
            建议在 {"`.qoder-credits/overrides/<sessionId>.json`"} 里手工填 {"`contextWindow`"}（如 qwen3-max=1000000），或等一笔带 input_tokens+ratio 的往返写入转录后自动反推生效。
          </Callout>
        )}

        {hasUsage && netAdv && c.userContextLimit != null && (
          <Stack gap="component">
            <Callout
              tone={netAdv.tone}
              title={`你真实的上下文占用 ${pct(c.netUserRatio ?? c.peakUserRatio ?? 0)}（${human(curCtx)} / 阈值 ${human(c.userContextLimit)}・${limitSrcLabel}）`}
            >
              {netAdv.text}
              {limitIsDefault && (
                <Text tone="secondary">
                  {` ⚙ 这里的 ${human(c.userContextLimit)} 是插件内置默认值，不是你在 Qoder「模型管理」里设的真实上限（插件读不到那个设置）。想按真实阈值算：在 ~/.qoder-credits-proxy/config.json 填 "userContextLimit": <你的上限>（对所有会话生效），或对本会话在 .qoder-credits/overrides/<会话id>.json 填同名字段，重跑报告即生效。`}
                </Text>
              )}
            </Callout>
            {ctxRows.length > 0 && (
              <Table
                headers={["对比口径", "数值", "说明"]}
                rows={ctxRows}
                density="compact"
              />
            )}
          </Stack>
        )}

        {c.thresholdNotEnforced && (
          <Callout tone="warning" title="⚠ 自动压缩不会在你设的阈值触发（本条最重要）">
            你的模型物理窗口是 {cwText}，Qoder 的自动压缩要等上下文涨到窗口 ~85%（≈{human(Math.round(c.contextWindow * 0.85))}）才触发；
            你在模型管理里设的 {human(c.userContextLimit)} 上限远在其下，永远不会触发自动压缩。
            请照上面「你真实的上下文占用」那条，到点自己手动压缩，别等它自动压。
          </Callout>
        )}

        {lh && (
          <Callout tone={lhTone} title="链路健康度">
            {lhText}
          </Callout>
        )}

        <Callout tone="info" title="度量口径">
          计费输入总量逐笔锁定真值（优先级：代理 promptTokens &gt; 转录 usage.input_tokens &gt; ratio{availTag(av, "contextRatio")} × {cwText}
          {cwIsFallback ? "，未拿到真窗口、全部 token 数字随之带 ≈" : ""}）；各类别/文件按块估算规模比例分摊
          {availTag(av, "categoryShare", "derived")}。{identityText}
          {cachedText ? ` ${cachedText}` : ""}
          {covPartial
            ? ` Credits 只来自 ${cov!.trips}/${cov!.roundTrips} 笔往返（占计费输入 ${pct(cov!.tokenShare)}），其余往返走代理实测、不经 Qoder 计费，故不要拿 Credits 去除以计费输入总量算单价。`
            : ""}
        </Callout>

        {byReq.length > 0 && (
          <ReportSection
            title="逐请求明细（每一次往返）"
            description={
              showCreditsChart
                ? "每个 round-trip 的真实输入规模与 credits；曲线骤降处为上下文压缩重置（顶部四项为会话累计，此处为每一次）"
                : `每个 round-trip 的真实输入规模；曲线骤降处为上下文压缩重置。credits 曲线未画：本会话只有 ${cov?.trips ?? 0}/${cov?.roundTrips ?? byReq.length} 笔往返带 credits（其余走代理实测、不经 Qoder 计费），画出来是一地零。`
            }
            meta={`${byReq.length} 次往返 · 压缩 ${orDash(s.compactions, av, "compactions")} 次`}
            divided
          >
            {showCreditsChart ? (
              <ChartComparisonGrid>
                <ChartContainer title="每次输入 tokens" ariaLabel="每次输入 tokens">
                  <LineChart
                    categories={reqLabels}
                    series={[{ name: "输入 tokens", data: reqInputs, tone: "info" }]}
                    height={220}
                    valueFormatter={human}
                    ariaLabel="每次请求输入 tokens"
                  />
                </ChartContainer>
                <ChartContainer title="每次 credits" ariaLabel="每次 credits">
                  <LineChart
                    categories={reqLabels}
                    series={[{ name: "credits", data: reqCredits, tone: "warning" }]}
                    height={220}
                    ariaLabel="每次请求 credits"
                  />
                </ChartContainer>
              </ChartComparisonGrid>
            ) : (
              <ChartContainer title="每次输入 tokens" ariaLabel="每次输入 tokens">
                <LineChart
                  categories={reqLabels}
                  series={[{ name: "输入 tokens", data: reqInputs, tone: "info" }]}
                  height={220}
                  valueFormatter={human}
                  ariaLabel="每次请求输入 tokens"
                />
              </ChartContainer>
            )}
          </ReportSection>
        )}

        {hasUsage && ccItems.length > 0 && (
          <ReportSection
            title="压缩单笔成本（会话里最贵的那几笔调用）"
            description="每次压缩本身就是一笔普通模型调用：整份上下文当 prompt 进去、摘要当 completion 出来。此前报告只显示「压缩 N 次」，把单笔最贵的开销藏成了一个计数。「省下」= 压缩前规模 − 压缩后首轮实测输入（地板）。口径列：实测=能在代理日志里唯一对上的供应商真值；自估=客户端在压缩边界里写的前后规模。"
            meta={`${ccItems.length} 次 · 输入累计 ${human(ccost?.totals.preTokens ?? 0)} · 摘要累计 ${human(ccost?.totals.postTokens ?? 0)} · 累计省下 ${human(ccost?.totals.savedTokens ?? 0)} · 其中 ${ccost?.totals.measured ?? 0} 笔为供应商实测`}
            divided
          >
            <Table
              headers={["第几次", "时刻", "触发", "输入", "摘要输出", "压缩后首轮", "省下", "耗时", "口径"]}
              rows={compactRows}
              density="compact"
              stickyHeader
            />
          </ReportSection>
        )}

        {sub && subItems.length > 0 && (
          <ReportSection
            title="子代理账（Agent 派发）"
            description="子代理的每次往返只写进它自己的独立转录，不计入上方主链任何数字；官方 UI 的一场会话扣费 = 主链 + 各子代理。"
            meta={`${subItems.length} 个子代理 · 主链 ${t.credits} + 子代理 ${sub.totals.credits} = 合计 ${sub.combined.credits} Credits`}
            divided
          >
            <Table
              headers={["子代理", "类型", "往返", "计费输入", "峰值占比", "Credits", "原价", "备注"]}
              rows={subRows}
              rowTone={subTones}
              density="compact"
              stickyHeader
            />
          </ReportSection>
        )}

        {hasUsage && r.byCategory.length > 0 && (
          <ReportSection
            title="按类别占比"
            description={`会话计费输入 token 在各来源间的分布（完整划分，占比之和 = 100%）${sysNote}`}
            meta={human(t.billedInputTokens) + ` tokens${availTag(av, "categoryShare", "derived")}`}
            divided
          >
            <ChartContainer ariaLabel="按类别占比">
              <PieChart donut data={pieData} centerLabel="计费输入" valueFormatter={human} />
            </ChartContainer>
          </ReportSection>
        )}

        {hasUsage && catDetail.length > 0 && (
          <ReportSection
            title="按类别下钻（工具 / 文件路径）"
            description="每个类别的消耗再拆到工具与具体文件/路径：工具返回、工具调用可精确到路径，其余类别为整体（无文件归属）。数值均为重发计费 token。"
            meta={`占总额=占计费输入总量 · 占本类=占该类别 · 程数=存活往返累计${availTag(av, "fileShare", "derived")}`}
            divided
          >
            <Table
              headers={["类别", "工具", "文件 / 路径", "重发 tokens", "占总额", "占本类", "程数"]}
              rows={detailRows}
              rowTone={detailTones}
              density="compact"
              stickyHeader
            />
          </ReportSection>
        )}

        {hasUsage && tools.length > 0 && (
          <ReportSection
            title="按工具占比"
            description="各工具相关内容（调用参数 + 返回）重发累计的计费 token 占比（仅工具相关块，非完整划分，占比之和 < 100%）。「单次」= 平均每次调用带来的重发 token：总量榜会把「次数少但每次极贵」的工具埋掉，这一列专门把它捞出来。"
            meta={`token 占比${availTag(av, "toolShare", "derived")} · 调用次数为实测`}
            divided
          >
            <Stack gap="component">
              <ChartContainer ariaLabel="按工具占比">
                <BarChart horizontal categories={toolCategories} series={toolSeries} valueFormatter={human} ariaLabel="按工具占比" />
              </ChartContainer>
              <Table
                headers={["工具", "重发 tokens", "占比", "调用", "单次"]}
                rows={toolRows}
                density="compact"
                stickyHeader
              />
            </Stack>
          </ReportSection>
        )}

        {hasUsage && fileRows.length > 0 && (
          <ReportSection
            title="按文件占比"
            description="精确到路径/文件名：内容随上下文被重复发送累计的计费 token 占比（Top 20，仅可归因文件的块）。「单次读取」= 这个文件平均每次被读取最终烧掉多少（含此后每一程的重发）——读一次就烧掉十几万的文件，在按总量排序的榜上毫不起眼。"
            meta={`程数=存活往返累计 · 读取=返回次数（实测）${availTag(av, "fileShare", "derived")}`}
            divided
          >
            <Table
              headers={["文件", "种类", "重发 tokens", "占比", "单次读取", "程数", "读取"]}
              rows={fileRows}
              density="compact"
              stickyHeader
            />
          </ReportSection>
        )}

        {!hasUsage && residueRows.length > 0 && (
          <ReportSection
            title="工具调用与文件读取（计数为实测）"
            description="占比与 token 一律不可用，但 tool_use 块两种转录都写，所以「谁被调了几次、谁被读了几次」仍是真值 —— IDE 端不是一无所有。"
            meta={`${t.toolCalls ?? 0} 次工具调用${availTag(av, "toolCalls")} · ${t.fileReads ?? 0} 次文件读取${availTag(av, "fileReads")} · ${s.turns} 轮对话`}
            divided
          >
            <Table
              headers={["工具 / 文件", "种类", "调用", "读取", "程数"]}
              rows={residueRows}
              density="compact"
              stickyHeader
            />
          </ReportSection>
        )}
      </Stack>
    </ReportShell>
  );
}
