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
const REPORT = {"schemaVersion":3.2,"generatedAt":"2026-11-10T14:04:41.801Z","source":"desktop-rich","usageSource":"transcript-ratio","availability":{"credits":"measured","roundTrips":"measured","contextRatio":"measured","tokens":"derived","outputTokens":"unavailable","cachedTokens":"unavailable","categoryShare":"derived","toolShare":"derived","fileShare":"derived","systemPrompt":"derived","contextWindow":"fallback","compactions":"measured","compactionCost":"measured","model":"measured","title":"measured","toolCalls":"measured","fileReads":"measured","userTurns":"measured","userContextLimit":"fallback"},"session":{"id":"a8f9c8fd-bad9-4270-84f2-32aff0742e09","title":"还有什么app性能指标可以加进去?","titleSource":"first-user","model":"lmodel","modelSource":"runtime-config","cwd":"D:\\workspace\\claudecode-test\\moblie-xn","turns":6,"roundTrips":137,"compactions":0,"startedAt":"2026-11-10T13:18:00.353Z","endedAt":"2026-11-10T14:04:41.470Z"},"context":{"contextWindow":200000,"contextWindowSource":"fallback","systemPromptTokens":0,"netContextTokens":54390,"peakContextTokens":54390,"peakContextRatio":0.271948,"peakSessionTokens":54390,"peakSessionRatio":0.271948,"peakSessionNotable":false,"peakAdvice":{"level":"low","tone":"info","text":"低于盈亏线（39%）。此时压缩在 token 上是亏的：省下的还不够付摘要输出加压缩后重读，别压"},"userContextLimit":200000,"userContextLimitSource":"default","peakUserRatio":0.271948,"peakUserAdvice":{"level":"low","tone":"info","text":"低于盈亏线（39%）。此时压缩在 token 上是亏的：省下的还不够付摘要输出加压缩后重读，别压"},"currentContextTokens":54390,"netUserRatio":0.27195,"netUserAdvice":{"level":"low","tone":"info","text":"低于盈亏线（39%）。此时压缩在 token 上是亏的：省下的还不够付摘要输出加压缩后重读，别压"},"netWindowRatio":0.27195,"observedAutoCompactions":0,"observedAutoTriggerTokens":null,"autoTriggerRatio":null,"thresholdNotEnforced":false},"totals":{"billedInputTokens":5139222,"netContextTokens":54390,"peakContextTokens":54390,"amplification":94.49,"attributedTokens":5139222,"coverage":1,"credits":851.867,"originalCredits":851.867,"outputTokens":0,"cachedTokens":0,"cachedTrips":0,"cachedShare":0,"toolCalls":248,"fileReads":166},"creditsCoverage":{"trips":137,"roundTrips":137,"tokens":5139222,"tokenShare":0.999999961083604,"full":true},"compactionCost":{"count":0,"items":[],"totals":{"preTokens":0,"postTokens":0,"savedTokens":0,"measured":0}},"proxy":{"matched":0,"requests":137,"breakdown":{"proxy":0,"transcriptTokens":0,"transcriptRatio":137},"logPath":"C:\\Users\\williamzeng\\.qoder-credits-proxy\\usage.jsonl","logExists":false,"logRecords":0,"configured":false,"enabled":true,"port":49787,"lastRecordAt":null,"dormant":false,"status":null,"statusSuperseded":false},"byCategory":[{"key":"tool_result","label":"工具返回","tokens":2872095,"share":0.5588579319794958},{"key":"assistant_thinking","label":"模型思考","tokens":938101,"share":0.18253748896698696},{"key":"assistant_tool_use","label":"工具调用","tokens":659860,"share":0.12839686701394992},{"key":"assistant_text","label":"模型回复","tokens":33807,"share":0.006578247128643811},{"key":"user_input","label":"用户输入","tokens":2052,"share":0.0003993459561857796},{"key":"attachment","label":"附件/技能","tokens":633307,"share":0.1232300800383409}],"byCategoryDetail":[{"key":"tool_result","label":"工具返回","tokens":2872095,"share":0.5588579319794958,"children":[{"tool":"Read","label":"src/mobile_perf/kit.py","kind":"read","tokens":407537,"share":0.07929934775360223,"catShare":0.14189536054846882,"trips":427},{"tool":"Read","label":"docs/设计方案-App性能测试组件.md","kind":"read","tokens":197769,"share":0.038482299933744746,"catShare":0.06885882391869967,"trips":119},{"tool":"Bash","label":"（无路径）","kind":"shell","tokens":192433,"share":0.037443947895988594,"catShare":0.06700083465463345,"trips":3404},{"tool":"Read","label":"D:/workspace/workbuddyspace/docs/Agent对齐入口.md","kind":"read","tokens":180944,"share":0.035208389269798405,"catShare":0.0630006075874936,"trips":135},{"tool":"Read","label":"tests/unit/test_supplement.py","kind":"read","tokens":158752,"share":0.030890294537989724,"catShare":0.05527396637026361,"trips":108},{"tool":"Read","label":"src/mobile_perf/report.py","kind":"read","tokens":153722,"share":0.029911627683644533,"catShare":0.05352277559646764,"trips":215},{"tool":"Read","label":"src/mobile_perf/supplement.py","kind":"read","tokens":151211,"share":0.029422967667369158,"catShare":0.05264838518646751,"trips":118},{"tool":"Read","label":"src/mobile_perf/frameinfo.py","kind":"read","tokens":150686,"share":0.029320711149044675,"catShare":0.05246541110222702,"trips":118},{"tool":"Read","label":"src/mobile_perf/metrics.py","kind":"read","tokens":131272,"share":0.025543153375678508,"catShare":0.045705987003179314,"trips":131},{"tool":"Read","label":"src/mobile_perf/logwatch.py","kind":"read","tokens":100861,"share":0.019625760352887673,"catShare":0.03511761975601293,"trips":112},{"tool":"Read","label":"GLOSSARY.md","kind":"read","tokens":98638,"share":0.01919325104204511,"catShare":0.03434370337030359,"trips":121},{"tool":"Read","label":"src/mobile_perf/collector.py","kind":"read","tokens":96066,"share":0.018692685459280163,"catShare":0.03344800957386427,"trips":117},{"tool":"Read","label":"D:/workspace/qoderworktest/projects/testplat-auto/overview.md","kind":"read","tokens":68976,"share":0.013421544913007708,"catShare":0.024016022937114072,"trips":128},{"tool":"Read","label":"src/mobile_perf/judge.py","kind":"read","tokens":58456,"share":0.011374419570437031,"catShare":0.020352971514868562,"trips":113},{"tool":"Read","label":"src/mobile_perf/session.py","kind":"read","tokens":56401,"share":0.0109746904364579,"catShare":0.019637710782032084,"trips":117},{"tool":null,"label":"其他 67 项","kind":null,"tokens":668370,"share":0.13005284093852137,"catShare":0.23271181009790684,"trips":12056}]},{"key":"assistant_thinking","label":"模型思考","tokens":938101,"share":0.18253748896698696,"children":[]},{"key":"assistant_tool_use","label":"工具调用","tokens":659860,"share":0.12839686701394992,"children":[{"tool":"Bash","label":"（无路径）","kind":"shell","tokens":73556,"share":0.014312693698407425,"catShare":0.11147229703706397,"trips":3404},{"tool":"Edit","label":"src/mobile_perf/supplement.py","kind":"write","tokens":70350,"share":0.01368874676045885,"catShare":0.10661277863556913,"trips":1165},{"tool":"Edit","label":"tests/unit/test_supplement.py","kind":"write","tokens":52667,"share":0.01024799263273852,"catShare":0.07981497423628808,"trips":560},{"tool":"Write","label":"tests/unit/test_battery.py","kind":"write","tokens":48580,"share":0.009452823933565297,"catShare":0.07362192048298405,"trips":89},{"tool":"Edit","label":"src/mobile_perf/kit.py","kind":"write","tokens":42515,"share":0.008272595453649653,"catShare":0.06442988560422476,"trips":893},{"tool":"Edit","label":"src/mobile_perf/frameinfo.py","kind":"write","tokens":33925,"share":0.006601240952869702,"catShare":0.051412788383321674,"trips":234},{"tool":"Write","label":".scratch/perf-metrics-expansion/spec.md","kind":"write","tokens":26862,"share":0.005226803449276083,"catShare":0.040708185260534484,"trips":104},{"tool":"Write","label":"src/mobile_perf/battery.py","kind":"write","tokens":20795,"share":0.0040462868482269414,"catShare":0.03151390639295992,"trips":94},{"tool":"Edit","label":"src/mobile_perf/metrics.py","kind":"write","tokens":20038,"share":0.0038990112751464997,"catShare":0.030366872384221685,"trips":331},{"tool":"TaskCreate","label":"（无路径）","kind":"other","tokens":16297,"share":0.0031710325196973306,"catShare":0.024697117565593,"trips":854},{"tool":"Edit","label":"tests/unit/test_frameinfo.py","kind":"write","tokens":16120,"share":0.0031365768735462964,"catShare":0.02442876486390838,"trips":73},{"tool":"Edit","label":"src/mobile_perf/report.py","kind":"write","tokens":15629,"share":0.00304115164469617,"catShare":0.023685559588971578,"trips":397},{"tool":"Edit","label":"tests/contract/test_metrics_dictionary.py","kind":"write","tokens":14835,"share":0.002886528334961277,"catShare":0.02248129882053637,"trips":311},{"tool":"Edit","label":"GLOSSARY.md","kind":"write","tokens":14201,"share":0.0027632921946015997,"catShare":0.021521492376456324,"trips":176},{"tool":"Edit","label":"tests/unit/test_kit_logwatch.py","kind":"write","tokens":13608,"share":0.002647822859227548,"catShare":0.020622176543761542,"trips":61},{"tool":null,"label":"其他 67 项","kind":null,"tokens":179884,"share":0.03500226758288047,"catShare":0.2726099818236031,"trips":8793}]},{"key":"assistant_text","label":"模型回复","tokens":33807,"share":0.006578247128643811,"children":[]},{"key":"user_input","label":"用户输入","tokens":2052,"share":0.0003993459561857796,"children":[]},{"key":"attachment","label":"附件/技能","tokens":633307,"share":0.1232300800383409,"children":[]}],"byTool":[{"tool":"Read","tokens":2538872,"calls":38,"perCall":66812,"share":0.4940187605170316},{"tool":"Edit","tokens":413925,"calls":102,"perCall":4058,"share":0.08054243647181898},{"tool":"Bash","tokens":265989,"calls":60,"perCall":4433,"share":0.051756641594396205},{"tool":"Write","tokens":173402,"calls":12,"perCall":14450,"share":0.03374084259928494},{"tool":"Grep","tokens":116009,"calls":14,"perCall":8286,"share":0.022573186053562545},{"tool":"TaskCreate","tokens":20587,"calls":7,"perCall":2941,"share":0.004005809631773138},{"tool":"TaskUpdate","tokens":3142,"calls":14,"perCall":224,"share":0.0006113342862971415},{"tool":"Skill","tokens":30,"calls":1,"perCall":30,"share":0.000005787839285809636}],"byFile":[{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\kit.py","label":"src/mobile_perf/kit.py","kind":"search","tool":"Grep","selfTokens":19868,"reads":17,"trips":2870,"billed":492716,"perRead":28983,"share":0.09587359910418589},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\supplement.py","label":"src/mobile_perf/supplement.py","kind":"read","tool":"Read","selfTokens":12294,"reads":25,"trips":2566,"billed":229902,"perRead":9196,"share":0.04473471968326512},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_supplement.py","label":"tests/unit/test_supplement.py","kind":"read","tool":"Read","selfTokens":11663,"reads":13,"trips":1336,"billed":215698,"perRead":16592,"share":0.041970938203954394},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\docs\\设计方案-App性能测试组件.md","label":"docs/设计方案-App性能测试组件.md","kind":"read","tool":"Read","selfTokens":7111,"reads":1,"trips":238,"billed":198635,"perRead":198635,"share":0.03865079587978231},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\report.py","label":"src/mobile_perf/report.py","kind":"search","tool":"Grep","selfTokens":8058,"reads":9,"trips":1654,"billed":194923,"perRead":21658,"share":0.03792847661820777},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\frameinfo.py","label":"src/mobile_perf/frameinfo.py","kind":"read","tool":"Read","selfTokens":7444,"reads":4,"trips":704,"billed":186727,"perRead":46682,"share":0.03633374287308437},{"attr":"file:D:\\workspace\\workbuddyspace\\docs\\Agent对齐入口.md","label":"D:/workspace/workbuddyspace/docs/Agent对齐入口.md","kind":"read","tool":"Read","selfTokens":5489,"reads":1,"trips":270,"billed":181605,"perRead":181605,"share":0.03533714549312918},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\metrics.py","label":"src/mobile_perf/metrics.py","kind":"read","tool":"Read","selfTokens":5653,"reads":6,"trips":924,"billed":154133,"perRead":25689,"share":0.02999159222703229},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\GLOSSARY.md","label":"GLOSSARY.md","kind":"read","tool":"Read","selfTokens":4662,"reads":4,"trips":594,"billed":114320,"perRead":28580,"share":0.022244630347941486},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\logwatch.py","label":"src/mobile_perf/logwatch.py","kind":"read","tool":"Read","selfTokens":4712,"reads":4,"trips":624,"billed":114055,"perRead":28514,"share":0.022192998878529106},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\collector.py","label":"src/mobile_perf/collector.py","kind":"read","tool":"Read","selfTokens":4053,"reads":2,"trips":424,"billed":108180,"perRead":54090,"share":0.021049851897320636},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_kit.py","label":"tests/unit/test_kit.py","kind":"read","tool":"Read","selfTokens":5142,"reads":8,"trips":802,"billed":73109,"perRead":9139,"share":0.014225737162122856},{"attr":"file:D:\\workspace\\qoderworktest\\projects\\testplat-auto\\overview.md","label":"D:/workspace/qoderworktest/projects/testplat-auto/overview.md","kind":"read","tool":"Read","selfTokens":2272,"reads":1,"trips":256,"billed":69620,"perRead":69620,"share":0.013546757015705693},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\contract\\test_metrics_dictionary.py","label":"tests/contract/test_metrics_dictionary.py","kind":"read","tool":"Read","selfTokens":3129,"reads":6,"trips":844,"billed":67866,"perRead":11311,"share":0.01320549742981488},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\judge.py","label":"src/mobile_perf/judge.py","kind":"search","tool":"Grep","selfTokens":2282,"reads":2,"trips":484,"billed":60341,"perRead":30170,"share":0.011741191057296804},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_frameinfo.py","label":"tests/unit/test_frameinfo.py","kind":"read","tool":"Read","selfTokens":3407,"reads":4,"trips":602,"billed":59273,"perRead":14818,"share":0.011533387257178918},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_battery.py","label":"tests/unit/test_battery.py","kind":"write","tool":"Write","selfTokens":2863,"reads":4,"trips":678,"billed":58120,"perRead":14530,"share":0.011309094523071762},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\session.py","label":"src/mobile_perf/session.py","kind":"read","tool":"Read","selfTokens":2081,"reads":1,"trips":234,"billed":57004,"perRead":57004,"share":0.011091952791777021},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_kit_logwatch.py","label":"tests/unit/test_kit_logwatch.py","kind":"read","tool":"Read","selfTokens":2673,"reads":2,"trips":336,"billed":55514,"perRead":27757,"share":0.010802090194308223},{"attr":"file:C:\\Users\\williamzeng\\.qoder-cn\\memory\\feedback-workbench-preflight-protocol.md","label":"C:/Users/williamzeng/.qoder-cn/memory/feedback-workbench-preflight-protocol.md","kind":"read","tool":"Read","selfTokens":1545,"reads":1,"trips":272,"billed":51816,"perRead":51816,"share":0.010082383915073547},{"attr":"file:C:\\Users\\williamzeng\\.qoder-cn\\memory\\reference-qoder-workbench.md","label":"C:/Users/williamzeng/.qoder-cn/memory/reference-qoder-workbench.md","kind":"read","tool":"Read","selfTokens":1538,"reads":1,"trips":272,"billed":51581,"perRead":51581,"share":0.01003670321125121},{"attr":"file:D:\\workspace\\qoderworktest\\projects\\app-performance-auto\\overview.md","label":"D:/workspace/qoderworktest/projects/app-performance-auto/overview.md","kind":"read","tool":"Read","selfTokens":1451,"reads":1,"trips":266,"billed":46940,"perRead":46940,"share":0.009133609614015693},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_metrics.py","label":"tests/unit/test_metrics.py","kind":"read","tool":"Read","selfTokens":2656,"reads":6,"trips":728,"billed":41948,"perRead":6991,"share":0.008162239058462683},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\jank.py","label":"src/mobile_perf/jank.py","kind":"read","tool":"Read","selfTokens":1460,"reads":1,"trips":226,"billed":38478,"perRead":38478,"share":0.007487219374588848},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\adb.py","label":"src/mobile_perf/adb.py","kind":"read","tool":"Read","selfTokens":1128,"reads":1,"trips":226,"billed":29729,"perRead":29729,"share":0.005784646201737136},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\perf-metrics-expansion\\spec.md","label":".scratch/perf-metrics-expansion/spec.md","kind":"write","tool":"Write","selfTokens":1157,"reads":1,"trips":208,"billed":27924,"perRead":27924,"share":0.005433433594620332},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\battery.py","label":"src/mobile_perf/battery.py","kind":"write","tool":"Write","selfTokens":1110,"reads":2,"trips":354,"billed":23828,"perRead":11914,"share":0.004636495513613576},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\perf-metrics-expansion\\issues\\01-battery-consumed-mah.md","label":".scratch/perf-metrics-expansion/issues/01-battery-consumed-mah.md","kind":"write","tool":"Write","selfTokens":914,"reads":3,"trips":522,"billed":19680,"perRead":6560,"share":0.003829411835991375},{"attr":"file:C:\\Users\\williamzeng\\.qoder-cn\\memory\\reference-shared-preferences.md","label":"C:/Users/williamzeng/.qoder-cn/memory/reference-shared-preferences.md","kind":"read","tool":"Read","selfTokens":566,"reads":1,"trips":272,"billed":18982,"perRead":18982,"share":0.00369361119477775},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\perf-metrics-expansion\\issues\\05-thermal-status.md","label":".scratch/perf-metrics-expansion/issues/05-thermal-status.md","kind":"write","tool":"Write","selfTokens":1077,"reads":5,"trips":508,"billed":16412,"perRead":3282,"share":0.003193478689993223},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\perf-metrics-expansion\\issues\\04-proc-thread-fd.md","label":".scratch/perf-metrics-expansion/issues/04-proc-thread-fd.md","kind":"write","tool":"Write","selfTokens":894,"reads":3,"trips":378,"billed":15563,"perRead":5188,"share":0.0030283193614873164},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\docs\\agents\\domain.md","label":"docs/agents/domain.md","kind":"read","tool":"Read","selfTokens":544,"reads":1,"trips":242,"billed":15504,"perRead":15504,"share":0.0030167953097002442},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\perf-metrics-expansion\\issues\\02-frame-frozen-streak.md","label":".scratch/perf-metrics-expansion/issues/02-frame-frozen-streak.md","kind":"write","tool":"Write","selfTokens":733,"reads":3,"trips":478,"billed":14834,"perRead":4945,"share":0.002886372938897737},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\perf-metrics-expansion\\issues\\03-crash-anr-counts.md","label":".scratch/perf-metrics-expansion/issues/03-crash-anr-counts.md","kind":"write","tool":"Write","selfTokens":743,"reads":3,"trips":442,"billed":14308,"perRead":4769,"share":0.002784165120881622},{"attr":"file:C:\\Users\\williamzeng\\AppData\\Local\\Temp\\mp-baseline.log","label":"C:/Users/williamzeng/AppData/Local/Temp/mp-baseline.log","kind":"read","tool":"Read","selfTokens":615,"reads":1,"trips":194,"billed":13805,"perRead":13805,"share":0.0026862871316155387},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\docs\\agents\\issue-tracker.md","label":"docs/agents/issue-tracker.md","kind":"read","tool":"Read","selfTokens":484,"reads":1,"trips":242,"billed":13794,"perRead":13794,"share":0.0026840605328950695},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\netproxy_addon.py","label":"src/mobile_perf/netproxy_addon.py","kind":"search","tool":"Grep","selfTokens":403,"reads":1,"trips":254,"billed":12222,"perRead":12222,"share":0.0023781561150227576},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_logwatch.py","label":"tests/unit/test_logwatch.py","kind":"write","tool":"Edit","selfTokens":788,"reads":2,"trips":248,"billed":11182,"perRead":5591,"share":0.002175800381609978},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests","label":"tests","kind":"search","tool":"Grep","selfTokens":636,"reads":1,"trips":146,"billed":10668,"perRead":10668,"share":0.0020758198663636267},{"attr":"file:C:\\Users\\williamzeng\\AppData\\Local\\Temp\\qoder-log-20261110-moblie-xn.json","label":"C:/Users/williamzeng/AppData/Local/Temp/qoder-log-20261110-moblie-xn.json","kind":"write","tool":"Write","selfTokens":320,"reads":1,"trips":250,"billed":9506,"perRead":9506,"share":0.0018497708952157125},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\src\\mobile_perf\\har_writer.py","label":"src/mobile_perf/har_writer.py","kind":"search","tool":"Grep","selfTokens":266,"reads":1,"trips":252,"billed":7985,"perRead":7985,"share":0.00155365648304288},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\pyproject.toml","label":"pyproject.toml","kind":"read","tool":"Read","selfTokens":279,"reads":1,"trips":216,"billed":7006,"perRead":7006,"share":0.0013632382436094815},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\CLAUDE.md","label":"CLAUDE.md","kind":"read","tool":"Read","selfTokens":194,"reads":1,"trips":266,"billed":6276,"perRead":6276,"share":0.0012211717885038233},{"attr":"file:D:\\workspace\\workbuddyspace\\tools\\distill_l3_to_l1.py","label":"D:/workspace/workbuddyspace/tools/distill_l3_to_l1.py","kind":"read","tool":"Read","selfTokens":1205,"reads":2,"trips":90,"billed":6196,"perRead":3098,"share":0.0012056357053137857},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\tests\\unit\\test_kit_collect.py","label":"tests/unit/test_kit_collect.py","kind":"search","tool":"Grep","selfTokens":239,"reads":1,"trips":214,"billed":5943,"perRead":5943,"share":0.00115640938717787},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\docs\\设计方案-M6-GPU与弱网.md","label":"docs/设计方案-M6-GPU与弱网.md","kind":"search","tool":"Grep","selfTokens":167,"reads":1,"trips":260,"billed":5226,"perRead":5226,"share":0.0010168835209095487},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\.scratch\\tmp\\render_check.py","label":".scratch/tmp/render_check.py","kind":"write","tool":"Write","selfTokens":627,"reads":1,"trips":64,"billed":4558,"perRead":4558,"share":0.0008868574124463615},{"attr":"file:C:\\Users\\williamzeng\\AppData\\Local\\Temp\\qoder-candidate-20261110.json","label":"C:/Users/williamzeng/AppData/Local/Temp/qoder-candidate-20261110.json","kind":"write","tool":"Write","selfTokens":474,"reads":1,"trips":52,"billed":2795,"perRead":2795,"share":0.000543952569384734},{"attr":"file:C:\\Users\\williamzeng\\.qoder-cn\\memory\\feedback-commit-scope.md","label":"C:/Users/williamzeng/.qoder-cn/memory/feedback-commit-scope.md","kind":"read","tool":"Read","selfTokens":541,"reads":1,"trips":36,"billed":2204,"perRead":2204,"share":0.0004288101782658163},{"attr":"file:C:\\Users\\williamzeng\\AppData\\Local\\Temp\\qoder-log-20261110-impl.json","label":"C:/Users/williamzeng/AppData/Local/Temp/qoder-log-20261110-impl.json","kind":"write","tool":"Write","selfTokens":357,"reads":1,"trips":52,"billed":2105,"perRead":2105,"share":0.00040968579592900854},{"attr":"file:D:\\workspace\\claudecode-test\\moblie-xn\\docs\\嵌入指南.md","label":"docs/嵌入指南.md","kind":"search","tool":"Grep","selfTokens":196,"reads":1,"trips":66,"billed":1470,"perRead":1470,"share":0.0002859460615880803}],"byAttr":[{"attr":"tool_result|Read","tokens":2516998,"share":0.4897623624907599},{"attr":"assistant_thinking","tokens":938101,"share":0.18253748896698696},{"attr":"attachment","tokens":633307,"share":0.1232300800383409},{"attr":"tool_use|Edit","tokens":369556,"share":0.07190886422492353},{"attr":"tool_result|Bash","tokens":192433,"share":0.037443947895988594},{"attr":"tool_use|Write","tokens":162587,"share":0.03163645644137066},{"attr":"tool_result|Grep","tokens":101929,"share":0.019833475415999915},{"attr":"tool_use|Bash","tokens":73556,"share":0.014312693698407425},{"attr":"tool_result|Edit","tokens":44370,"share":0.008633572246895238},{"attr":"assistant_text","tokens":33807,"share":0.006578247128643811},{"attr":"tool_use|Read","tokens":21875,"share":0.0042563980262702895},{"attr":"tool_use|TaskCreate","tokens":16297,"share":0.0031710325196973306},{"attr":"tool_use|Grep","tokens":14080,"share":0.0027397106375626552},{"attr":"tool_result|Write","tokens":10815,"share":0.0021043861579143315},{"attr":"tool_result|TaskCreate","tokens":4290,"share":0.0008347771120758},{"attr":"user_input","tokens":2052,"share":0.0003993459561857796},{"attr":"tool_use|TaskUpdate","tokens":1885,"share":0.0003668005717782836},{"attr":"tool_result|TaskUpdate","tokens":1257,"share":0.0002445337145188558},{"attr":"tool_use|Skill","tokens":25,"share":0.000004910893939474843},{"attr":"tool_result|Skill","tokens":5,"share":8.769453463347935e-7},{"attr":"system","tokens":0,"share":0}],"byRequest":[{"index":1,"time":"21:18","ratio":0.032934,"inputTokens":6587,"outputTokens":null,"usageSource":"transcript-ratio","credits":11.6,"originalCredits":11.6,"afterCompact":false},{"index":2,"time":"21:18","ratio":0.037102,"inputTokens":7420,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.444,"originalCredits":2.444,"afterCompact":false},{"index":3,"time":"21:18","ratio":0.043606,"inputTokens":8721,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.26,"originalCredits":3.26,"afterCompact":false},{"index":4,"time":"21:18","ratio":0.043833,"inputTokens":8767,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.309,"originalCredits":1.309,"afterCompact":false},{"index":5,"time":"21:18","ratio":0.045923,"inputTokens":9185,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.069,"originalCredits":2.069,"afterCompact":false},{"index":6,"time":"21:18","ratio":0.046365,"inputTokens":9273,"outputTokens":null,"usageSource":"transcript-ratio","credits":1.412,"originalCredits":1.412,"afterCompact":false},{"index":7,"time":"21:19","ratio":0.050879,"inputTokens":10176,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.627,"originalCredits":3.627,"afterCompact":false},{"index":8,"time":"21:19","ratio":0.05339,"inputTokens":10678,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.655,"originalCredits":3.655,"afterCompact":false},{"index":9,"time":"21:20","ratio":0.055286,"inputTokens":11057,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.14,"originalCredits":2.14,"afterCompact":false},{"index":10,"time":"21:20","ratio":0.05786,"inputTokens":11572,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.67,"originalCredits":3.67,"afterCompact":false},{"index":11,"time":"21:20","ratio":0.060043,"inputTokens":12009,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.386,"originalCredits":2.386,"afterCompact":false},{"index":12,"time":"21:21","ratio":0.060479,"inputTokens":12096,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.957,"originalCredits":2.957,"afterCompact":false},{"index":13,"time":"21:21","ratio":0.06215,"inputTokens":12430,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.284,"originalCredits":2.284,"afterCompact":false},{"index":14,"time":"21:21","ratio":0.062385,"inputTokens":12477,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.542,"originalCredits":2.542,"afterCompact":false},{"index":15,"time":"21:24","ratio":0.063415,"inputTokens":12683,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.649,"originalCredits":4.649,"afterCompact":false},{"index":16,"time":"21:24","ratio":0.067265,"inputTokens":13453,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.113,"originalCredits":3.113,"afterCompact":false},{"index":17,"time":"21:25","ratio":0.071543,"inputTokens":14309,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.565,"originalCredits":3.565,"afterCompact":false},{"index":18,"time":"21:25","ratio":0.072417,"inputTokens":14483,"outputTokens":null,"usageSource":"transcript-ratio","credits":2.241,"originalCredits":2.241,"afterCompact":false},{"index":19,"time":"21:25","ratio":0.080014,"inputTokens":16003,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.599,"originalCredits":4.599,"afterCompact":false},{"index":20,"time":"21:25","ratio":0.092261,"inputTokens":18452,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.322,"originalCredits":6.322,"afterCompact":false},{"index":21,"time":"21:25","ratio":0.098599,"inputTokens":19720,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.802,"originalCredits":4.802,"afterCompact":false},{"index":22,"time":"21:25","ratio":0.099499,"inputTokens":19900,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.079,"originalCredits":3.079,"afterCompact":false},{"index":23,"time":"21:25","ratio":0.101201,"inputTokens":20240,"outputTokens":null,"usageSource":"transcript-ratio","credits":3.283,"originalCredits":3.283,"afterCompact":false},{"index":24,"time":"21:25","ratio":0.109005,"inputTokens":21801,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.544,"originalCredits":5.544,"afterCompact":false},{"index":25,"time":"21:25","ratio":0.114464,"inputTokens":22893,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.891,"originalCredits":4.891,"afterCompact":false},{"index":26,"time":"21:25","ratio":0.124438,"inputTokens":24888,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.576,"originalCredits":6.576,"afterCompact":false},{"index":27,"time":"21:25","ratio":0.127366,"inputTokens":25473,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.568,"originalCredits":4.568,"afterCompact":false},{"index":28,"time":"21:27","ratio":0.128444,"inputTokens":25689,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.666,"originalCredits":7.666,"afterCompact":false},{"index":29,"time":"21:27","ratio":0.139707,"inputTokens":27941,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.312,"originalCredits":7.312,"afterCompact":false},{"index":30,"time":"21:28","ratio":0.1482,"inputTokens":29640,"outputTokens":null,"usageSource":"transcript-ratio","credits":9.091,"originalCredits":9.091,"afterCompact":false},{"index":31,"time":"21:28","ratio":0.153704,"inputTokens":30741,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.89,"originalCredits":5.89,"afterCompact":false},{"index":32,"time":"21:29","ratio":0.15741,"inputTokens":31482,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.578,"originalCredits":5.578,"afterCompact":false},{"index":33,"time":"21:30","ratio":0.158474,"inputTokens":31695,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.643,"originalCredits":7.643,"afterCompact":false},{"index":34,"time":"21:30","ratio":0.162391,"inputTokens":32478,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.232,"originalCredits":7.232,"afterCompact":false},{"index":35,"time":"21:31","ratio":0.165042,"inputTokens":33008,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.449,"originalCredits":5.449,"afterCompact":false},{"index":36,"time":"21:31","ratio":0.165482,"inputTokens":33096,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.657,"originalCredits":4.657,"afterCompact":false},{"index":37,"time":"21:32","ratio":0.165645,"inputTokens":33129,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.763,"originalCredits":4.763,"afterCompact":false},{"index":38,"time":"21:32","ratio":0.166349,"inputTokens":33270,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.783,"originalCredits":4.783,"afterCompact":false},{"index":39,"time":"21:32","ratio":0.166529,"inputTokens":33306,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.604,"originalCredits":4.604,"afterCompact":false},{"index":40,"time":"21:32","ratio":0.16669,"inputTokens":33338,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.642,"originalCredits":4.642,"afterCompact":false},{"index":41,"time":"21:33","ratio":0.167369,"inputTokens":33474,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.098,"originalCredits":7.098,"afterCompact":false},{"index":42,"time":"21:33","ratio":0.17224,"inputTokens":34448,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.565,"originalCredits":6.565,"afterCompact":false},{"index":43,"time":"21:34","ratio":0.172876,"inputTokens":34575,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.549,"originalCredits":5.549,"afterCompact":false},{"index":44,"time":"21:34","ratio":0.173857,"inputTokens":34771,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.276,"originalCredits":5.276,"afterCompact":false},{"index":45,"time":"21:34","ratio":0.174545,"inputTokens":34909,"outputTokens":null,"usageSource":"transcript-ratio","credits":4.93,"originalCredits":4.93,"afterCompact":false},{"index":46,"time":"21:34","ratio":0.175095,"inputTokens":35019,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.653,"originalCredits":5.653,"afterCompact":false},{"index":47,"time":"21:34","ratio":0.176256,"inputTokens":35251,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.385,"originalCredits":5.385,"afterCompact":false},{"index":48,"time":"21:36","ratio":0.176739,"inputTokens":35348,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.937,"originalCredits":7.937,"afterCompact":false},{"index":49,"time":"21:36","ratio":0.180635,"inputTokens":36127,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.62,"originalCredits":6.62,"afterCompact":false},{"index":50,"time":"21:36","ratio":0.181712,"inputTokens":36342,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.427,"originalCredits":5.427,"afterCompact":false},{"index":51,"time":"21:36","ratio":0.182038,"inputTokens":36408,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.071,"originalCredits":5.071,"afterCompact":false},{"index":52,"time":"21:36","ratio":0.18225,"inputTokens":36450,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.112,"originalCredits":5.112,"afterCompact":false},{"index":53,"time":"21:37","ratio":0.182549,"inputTokens":36510,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.098,"originalCredits":5.098,"afterCompact":false},{"index":54,"time":"21:37","ratio":0.183124,"inputTokens":36625,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.339,"originalCredits":5.339,"afterCompact":false},{"index":55,"time":"21:37","ratio":0.183527,"inputTokens":36705,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.224,"originalCredits":5.224,"afterCompact":false},{"index":56,"time":"21:37","ratio":0.184125,"inputTokens":36825,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.483,"originalCredits":5.483,"afterCompact":false},{"index":57,"time":"21:37","ratio":0.184714,"inputTokens":36943,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.256,"originalCredits":5.256,"afterCompact":false},{"index":58,"time":"21:38","ratio":0.184928,"inputTokens":36986,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.949,"originalCredits":5.949,"afterCompact":false},{"index":59,"time":"21:38","ratio":0.187998,"inputTokens":37600,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.619,"originalCredits":7.619,"afterCompact":false},{"index":60,"time":"21:38","ratio":0.190189,"inputTokens":38038,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.48,"originalCredits":6.48,"afterCompact":false},{"index":61,"time":"21:39","ratio":0.191217,"inputTokens":38243,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.961,"originalCredits":5.961,"afterCompact":false},{"index":62,"time":"21:39","ratio":0.191969,"inputTokens":38394,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.473,"originalCredits":5.473,"afterCompact":false},{"index":63,"time":"21:39","ratio":0.192462,"inputTokens":38492,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.427,"originalCredits":5.427,"afterCompact":false},{"index":64,"time":"21:40","ratio":0.193987,"inputTokens":38797,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.698,"originalCredits":7.698,"afterCompact":false},{"index":65,"time":"21:40","ratio":0.197353,"inputTokens":39471,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.386,"originalCredits":6.386,"afterCompact":false},{"index":66,"time":"21:40","ratio":0.199563,"inputTokens":39913,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.581,"originalCredits":6.581,"afterCompact":false},{"index":67,"time":"21:40","ratio":0.200363,"inputTokens":40073,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.829,"originalCredits":5.829,"afterCompact":false},{"index":68,"time":"21:40","ratio":0.200695,"inputTokens":40139,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.574,"originalCredits":5.574,"afterCompact":false},{"index":69,"time":"21:40","ratio":0.200858,"inputTokens":40172,"outputTokens":null,"usageSource":"transcript-ratio","credits":5.723,"originalCredits":5.723,"afterCompact":false},{"index":70,"time":"21:41","ratio":0.201403,"inputTokens":40281,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.035,"originalCredits":7.035,"afterCompact":false},{"index":71,"time":"21:41","ratio":0.203349,"inputTokens":40670,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.604,"originalCredits":6.604,"afterCompact":false},{"index":72,"time":"21:42","ratio":0.204153,"inputTokens":40831,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.541,"originalCredits":6.541,"afterCompact":false},{"index":73,"time":"21:42","ratio":0.205359,"inputTokens":41072,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.558,"originalCredits":6.558,"afterCompact":false},{"index":74,"time":"21:42","ratio":0.206618,"inputTokens":41324,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.262,"originalCredits":6.262,"afterCompact":false},{"index":75,"time":"21:42","ratio":0.207435,"inputTokens":41487,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.555,"originalCredits":6.555,"afterCompact":false},{"index":76,"time":"21:43","ratio":0.208476,"inputTokens":41695,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.301,"originalCredits":7.301,"afterCompact":false},{"index":77,"time":"21:43","ratio":0.210366,"inputTokens":42073,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.586,"originalCredits":6.586,"afterCompact":false},{"index":78,"time":"21:44","ratio":0.210897,"inputTokens":42179,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.934,"originalCredits":7.934,"afterCompact":false},{"index":79,"time":"21:45","ratio":0.213762,"inputTokens":42752,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.025,"originalCredits":8.025,"afterCompact":false},{"index":80,"time":"21:45","ratio":0.215645,"inputTokens":43129,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.093,"originalCredits":7.093,"afterCompact":false},{"index":81,"time":"21:45","ratio":0.216748,"inputTokens":43350,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.27,"originalCredits":7.27,"afterCompact":false},{"index":82,"time":"21:46","ratio":0.218562,"inputTokens":43712,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.962,"originalCredits":6.962,"afterCompact":false},{"index":83,"time":"21:46","ratio":0.219358,"inputTokens":43872,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.087,"originalCredits":7.087,"afterCompact":false},{"index":84,"time":"21:47","ratio":0.220747,"inputTokens":44149,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.656,"originalCredits":7.656,"afterCompact":false},{"index":85,"time":"21:47","ratio":0.222465,"inputTokens":44493,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.562,"originalCredits":7.562,"afterCompact":false},{"index":86,"time":"21:47","ratio":0.224216,"inputTokens":44843,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.866,"originalCredits":6.866,"afterCompact":false},{"index":87,"time":"21:47","ratio":0.224798,"inputTokens":44960,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.265,"originalCredits":6.265,"afterCompact":false},{"index":88,"time":"21:48","ratio":0.225508,"inputTokens":45102,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.663,"originalCredits":6.663,"afterCompact":false},{"index":89,"time":"21:48","ratio":0.226066,"inputTokens":45213,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.262,"originalCredits":6.262,"afterCompact":false},{"index":90,"time":"21:48","ratio":0.228066,"inputTokens":45613,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.799,"originalCredits":6.799,"afterCompact":false},{"index":91,"time":"21:48","ratio":0.229145,"inputTokens":45829,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.54,"originalCredits":6.54,"afterCompact":false},{"index":92,"time":"21:48","ratio":0.229605,"inputTokens":45921,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.218,"originalCredits":7.218,"afterCompact":false},{"index":93,"time":"21:48","ratio":0.230908,"inputTokens":46182,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.962,"originalCredits":6.962,"afterCompact":false},{"index":94,"time":"21:49","ratio":0.231673,"inputTokens":46335,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.396,"originalCredits":7.396,"afterCompact":false},{"index":95,"time":"21:49","ratio":0.233111,"inputTokens":46622,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.582,"originalCredits":7.582,"afterCompact":false},{"index":96,"time":"21:50","ratio":0.234402,"inputTokens":46880,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.482,"originalCredits":7.482,"afterCompact":false},{"index":97,"time":"21:50","ratio":0.235892,"inputTokens":47178,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.723,"originalCredits":7.723,"afterCompact":false},{"index":98,"time":"21:50","ratio":0.237293,"inputTokens":47459,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.594,"originalCredits":7.594,"afterCompact":false},{"index":99,"time":"21:51","ratio":0.238485,"inputTokens":47697,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.115,"originalCredits":8.115,"afterCompact":false},{"index":100,"time":"21:51","ratio":0.240488,"inputTokens":48098,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.958,"originalCredits":7.958,"afterCompact":false},{"index":101,"time":"21:51","ratio":0.241828,"inputTokens":48366,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.071,"originalCredits":7.071,"afterCompact":false},{"index":102,"time":"21:52","ratio":0.24213,"inputTokens":48426,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.698,"originalCredits":6.698,"afterCompact":false},{"index":103,"time":"21:52","ratio":0.242339,"inputTokens":48468,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.748,"originalCredits":6.748,"afterCompact":false},{"index":104,"time":"21:53","ratio":0.242632,"inputTokens":48526,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.86,"originalCredits":7.86,"afterCompact":false},{"index":105,"time":"21:53","ratio":0.244566,"inputTokens":48913,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.859,"originalCredits":7.859,"afterCompact":false},{"index":106,"time":"21:53","ratio":0.245547,"inputTokens":49109,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.909,"originalCredits":6.909,"afterCompact":false},{"index":107,"time":"21:53","ratio":0.245711,"inputTokens":49142,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.824,"originalCredits":6.824,"afterCompact":false},{"index":108,"time":"21:53","ratio":0.246084,"inputTokens":49217,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.834,"originalCredits":6.834,"afterCompact":false},{"index":109,"time":"21:54","ratio":0.246592,"inputTokens":49318,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.457,"originalCredits":7.457,"afterCompact":false},{"index":110,"time":"21:54","ratio":0.248081,"inputTokens":49616,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.799,"originalCredits":7.799,"afterCompact":false},{"index":111,"time":"21:54","ratio":0.249006,"inputTokens":49801,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.725,"originalCredits":7.725,"afterCompact":false},{"index":112,"time":"21:55","ratio":0.250121,"inputTokens":50024,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.321,"originalCredits":7.321,"afterCompact":false},{"index":113,"time":"21:55","ratio":0.250844,"inputTokens":50169,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.117,"originalCredits":7.117,"afterCompact":false},{"index":114,"time":"21:55","ratio":0.251144,"inputTokens":50229,"outputTokens":null,"usageSource":"transcript-ratio","credits":6.849,"originalCredits":6.849,"afterCompact":false},{"index":115,"time":"21:55","ratio":0.252148,"inputTokens":50430,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.154,"originalCredits":7.154,"afterCompact":false},{"index":116,"time":"21:55","ratio":0.252727,"inputTokens":50545,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.181,"originalCredits":7.181,"afterCompact":false},{"index":117,"time":"21:55","ratio":0.253087,"inputTokens":50617,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.061,"originalCredits":7.061,"afterCompact":false},{"index":118,"time":"21:56","ratio":0.253353,"inputTokens":50671,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.427,"originalCredits":7.427,"afterCompact":false},{"index":119,"time":"21:57","ratio":0.2541,"inputTokens":50820,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.234,"originalCredits":7.234,"afterCompact":false},{"index":120,"time":"21:58","ratio":0.255714,"inputTokens":51143,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.543,"originalCredits":8.543,"afterCompact":false},{"index":121,"time":"21:58","ratio":0.258716,"inputTokens":51743,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.726,"originalCredits":8.726,"afterCompact":false},{"index":122,"time":"21:59","ratio":0.261908,"inputTokens":52382,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.518,"originalCredits":8.518,"afterCompact":false},{"index":123,"time":"22:00","ratio":0.262711,"inputTokens":52542,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.848,"originalCredits":7.848,"afterCompact":false},{"index":124,"time":"22:00","ratio":0.263734,"inputTokens":52747,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.817,"originalCredits":7.817,"afterCompact":false},{"index":125,"time":"22:00","ratio":0.264537,"inputTokens":52907,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.592,"originalCredits":7.592,"afterCompact":false},{"index":126,"time":"22:00","ratio":0.26545,"inputTokens":53090,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.424,"originalCredits":7.424,"afterCompact":false},{"index":127,"time":"22:00","ratio":0.265664,"inputTokens":53133,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.459,"originalCredits":7.459,"afterCompact":false},{"index":128,"time":"22:01","ratio":0.266062,"inputTokens":53212,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.479,"originalCredits":7.479,"afterCompact":false},{"index":129,"time":"22:01","ratio":0.26655,"inputTokens":53310,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.505,"originalCredits":7.505,"afterCompact":false},{"index":130,"time":"22:01","ratio":0.266913,"inputTokens":53383,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.309,"originalCredits":7.309,"afterCompact":false},{"index":131,"time":"22:02","ratio":0.267034,"inputTokens":53407,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.279,"originalCredits":7.279,"afterCompact":false},{"index":132,"time":"22:02","ratio":0.267197,"inputTokens":53439,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.893,"originalCredits":7.893,"afterCompact":false},{"index":133,"time":"22:03","ratio":0.268732,"inputTokens":53746,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.027,"originalCredits":8.027,"afterCompact":false},{"index":134,"time":"22:03","ratio":0.270244,"inputTokens":54049,"outputTokens":null,"usageSource":"transcript-ratio","credits":8.573,"originalCredits":8.573,"afterCompact":false},{"index":135,"time":"22:03","ratio":0.271403,"inputTokens":54281,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.682,"originalCredits":7.682,"afterCompact":false},{"index":136,"time":"22:03","ratio":0.271531,"inputTokens":54306,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.418,"originalCredits":7.418,"afterCompact":false},{"index":137,"time":"22:04","ratio":0.271948,"inputTokens":54390,"outputTokens":null,"usageSource":"transcript-ratio","credits":7.57,"originalCredits":7.57,"afterCompact":false}],"identity":{"sumAttributed":5139222,"billedInputTokens":5139222,"absDiff":0,"ok":true},"pluginVersion":"2.7.4","selfCmd":"\"C:\\Users\\williamzeng\\.qoder-cn\\plugins\\cache\\qoder-marketplace\\qoder-credits-inspector\\2.7.4\\bin\\credits-inspector.cmd\" cli","linkHealth":{"matched":0,"requests":137,"coverage":0,"usageSource":"transcript-ratio","breakdown":{"proxy":0,"transcriptTokens":0,"transcriptRatio":137},"logRecords":0,"lastRecordAt":null,"recentRequests":0,"proxyErrors":null,"clientAbort":null,"clientAbortMaxMs":null,"upstreamRejected":null,"aborted":null,"truncated":null,"noUsage":null,"slowestMs":null,"supersededFailure":null},"subagents":{"scanned":false,"dir":null,"probedPaths":["C:\\Users\\williamzeng\\.qoder-cn\\projects\\D--workspace-claudecode-test-moblie-xn\\a8f9c8fd-bad9-4270-84f2-32aff0742e09\\subagents","C:\\Users\\williamzeng\\.qoder-cn\\projects\\a8f9c8fd-bad9-4270-84f2-32aff0742e09\\subagents"],"reason":"no-dir","count":0,"items":[],"totals":{"roundTrips":0,"billedInputTokens":0,"credits":0,"originalCredits":0},"combined":{"roundTrips":137,"billedInputTokens":5139222,"credits":851.867,"originalCredits":851.867}},"manual":null,"artifacts":{"report":"report.json","canvas":"还有什么app性能指标可以加进去___a8f9c8fd.canvas.tsx"}} as unknown as Report;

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
