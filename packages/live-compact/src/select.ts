// Span selection ported from dsh-live-compact 1.1.16 index.js
// (selectNewestChunk + plan.js selectCutIndexes). The DSH version walks a
// host session surface with a per-node token meter; here the same walk runs
// over plain entry records the extension builds from Pi's projected session
// entries. Pairing checks are re-expressed over tool-call ids because Pi
// has no toolPairingBalanced* helpers: a cut may not separate an assistant
// tool call from its result. The newest finished tool rounds (default 3,
// within a token budget) are reserved — the cut must end before they start.
// 1.0.7/1.0.8: selection splits by engine — local cuts only after the last
// user message; cloud drains turn by turn once the total (plus predicted
// growth) passes the keep budget. 1.0.9: ordinary cloud turns cut nothing
// at all (not even oversized-result pointers); only a drain or the urgent
// line selects, pointers stay inside the current tail segment, and the
// reservation is re-applied on every pass instead of being bypassed.
// 1.1.0: the newest checkpoint is a floor — a cut may not end at or left
// of it, so an already-cached prefix is never rewritten (issue #19).
// 1.1.1: a round holding a long read (>= CHUNK_MIN from a `read` call)
// drops out of the reservation and is tried first, cut confined to its
// own round; an oversized single result inside it is pointerised.
// 1.1.5: the reservation restarts after the newest checkpoint (#36), and
// a pointer cut never replaces a failed tool result (#33) — a span whose
// card cannot retain the complete failure diagnostics is not cut at all
// (the veto itself lives in plan.ts buildCard/toolExcerpt).
// 1.1.6/1.1.7: the legacy card marker only counts at the start of a
// message entry's text (a tool result merely mentioning it is no
// boundary); keptTokens is recounted over the retained rounds to the
// right of the actual cut; and a long-read cut that fails a later gate
// falls back to an ordinary selection with long reads disabled instead
// of returning nothing (issue #54 contests that fallback upstream; it is
// ported as released).
// 1.1.8: when the newest cloud phase is too small, selection retreats
// before the latest user and tries an older span (plan.ts); Pi marks
// every user entry untrusted, so that fallback never includes a user
// entry (PORTING.md #38, mapping A). 1.1.9: a long-read candidate no
// longer wins unconditionally — the ordinary candidate is computed too
// and the larger token span wins; after a non-pointer pick the start
// grows left again (low-water expansion) until the chunk rail, a
// checkpoint, a genuine user entry, an unbalanced tool pair, or a
// trial card rejection stops it. 1.1.11: an ordinary pick whose card
// is rejected retries once with the long-read candidate forced (#60).
// 1.1.12: that fallback is generalised — both candidates are computed
// once and evaluated in place, winner first, and every rejection exit
// of the first candidate (pointer pairing/permission, span bound,
// expansion exhaustion, failed-result pointer veto, card veto, final
// pairing check) falls through to the other candidate (#60).
// 1.1.18: pointer spans close forward over the rest of their tool pair
// (#91), and evaluation gains a size gate — a card that does not shrink
// its span is stashed as a non-shrinking fallback instead of silently
// dropped. 1.1.19 replaces the candidate list: card-guided
// right-trimming recovers the longest clean suffix when the full
// span's card is vetoed; ordinary selection plans up to 8 windows per
// pass (resolveOrdinaryWindow) and returns the oldest, packed forward;
// the long-read chunk preempts only on greater net savings
// (PORTING.md #54). Upstream's forceLongRead context flag and its
// decision-log diagnostics have no Pi counterpart and stay unported.
// 1.1.23 (carrot 0.21.0, PORTING.md #68): a mid-turn cut protects the
// newest successful open todo list — the span is shrunk inside its
// original window to keep the whole todo batch (call and results)
// live, a split cut needs one framed card of margin over the rewrite
// estimate on a warm prompt (todo-rewrite-margin), and the system
// floor is the LAST system entry with visible text (empty Pi 1.10
// prompt-diff entries are ignored, PORTING.md #68): dynamic system
// sections appended mid-turn and everything before them stay
// protected.

import {
  buildCard,
  CARD_HEADER_LINE_2,
  cutLongReadRound,
  estimateTokens,
  finishedToolRounds,
  isToolFailure,
  keptToolRounds,
  MARK,
  POINTER_CARD_FOOTER_LINE,
  pointerOnlyText,
  pointerSpanAllowed,
  RAIL_TOKENS,
  reservedCutEnd,
  roundHasLongRead,
  selectCutIndexes,
  TRUNK_SCOPE,
  type Card,
  type CardSpan,
  type CutItem,
  type CutItemType,
  type CutPick,
  type Engine,
  type RoundEvent,
} from "./plan.ts";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Upstream 1.0.9 adopted env knobs for chunk and pointer thresholds; Pi
// additionally clamps CHUNK_MIN <= CHUNK_MAX (PORTING.md #18).
export const CHUNK_MAX = parsePositiveInt(process.env.SPINE_CHUNK_MAX, RAIL_TOKENS);
export const CHUNK_MIN = Math.min(parsePositiveInt(process.env.SPINE_CHUNK_MIN, 1000), CHUNK_MAX);
export const POINTER_TOKENS = parsePositiveInt(process.env.SPINE_POINTER_TOKENS, CHUNK_MAX);
export const URGENT_TOKENS = 48000;
export const KEEP_ROUNDS = parsePositiveInt(process.env.SPINE_KEEP_ROUNDS, 3);
export const KEEP_ROUND_TOKENS = parsePositiveInt(process.env.SPINE_KEEP_ROUND_TOKENS, 32000);

export interface CallInfo {
  id: string;
  name: string;
  command: string;
  // Proma 差异（PORTING #55）：上游 0.17.0 删除了这个字段，但胶层仍在填充它并
  // 传给 CardSpan（读文件标签、观测掩码）。
  filePath: string;
  // 上游 1.1.22：调用条目自身的 seq。结果条目借此配到自己那次调用，不会被同 id
  // 首次调用的位置顶替（见 PORTING.md #62）。
  seq?: number;
  // 上游 1.1.23：todo_write 调用携带的清单（对象形态，或胶层已解析的 JSON 字符串）。
  // 只有轮中待办保护会读它；形态未知时保持 undefined（保守当作未完成）。
  todos?: unknown;
}

export interface SpanEntry {
  id: string;
  role: string;
  text: string;
  tokens: number;
  toolCalls: string[];
  toolResultFor: string | null;
  isError?: boolean;
  turn?: number | null;
  call?: CallInfo | null;
  // 上游 1.1.23：该（assistant）条目按顺序携带的全部工具调用。上游直接读消息内容；
  // Pi 把调用投影到条目上，选段才能把 todo_write 调用与本面的结果配对。
  calls?: CallInfo[];
  backgroundStart?: boolean;
  seq: number;
}

export interface Chunk {
  start: number;
  end: number;
  tokens: number;
  after: number;
  keptTokens: number;
  card: Card;
  // Tokens retained before the span; the commit-side guards (upstream's
  // drain minimum-saved rule, the card-usage budget check) key on it.
  prefix: number;
  pointerOnly?: boolean;
  // 上游 1.1.23：该段是覆盖未完成待办清单的窗口缩小后的一侧（上游 TODO_SPLIT 标记）。
  // 轮中成本门对这类刀额外要求一张卡片大小的热提示余量。
  todoSplit?: boolean;
}

// 1.1.6: the legacy marker is only meaningful at the beginning of an
// entry's text. A tool result or an ordinary sentence that merely
// mentions the marker must not create a permanent cut boundary.
// (Upstream restricts this to user/message events; a Pi card keeps the
// role of the entry it replaced, so any non-toolResult role counts here
// — PORTING.md #33.)
// Proma 差异（PORTING #43/#53）：普通切割现在把卡片落在 span 内第一个 toolResult
// 上（不再是 assistant 头部），所以 toolResult 必须继续算卡片 = checkpoint（地板），
// 否则后续切割会跨越它、把它再切一遍。只认完整的普通卡头或带页脚的指针卡：裸标记、
// 标记后接其他文本、正文中途提到标记，仍按普通工具结果处理，保留 #33 的防护。
export function isCardEntry(entry: SpanEntry): boolean {
  const text = entry.text.replace(/\r\n/g, "\n").trimStart();
  if (entry.role === "toolResult") {
    if (text.startsWith(`${MARK}\n${CARD_HEADER_LINE_2}`)) return true;
    // 指针卡（MARK + 工具行 + 页脚）也算地板；伪造的 MARK + 工具行不算。
    if (text.startsWith(`${MARK}\n* `) && text.includes(POINTER_CARD_FOOTER_LINE)) return true;
    return false;
  }
  return text === MARK || text.startsWith(`${MARK}\n`);
}

// Checkpoints stop span expansion and tail walks: our own cards, plus
// Pi's official compaction summaries (upstream isCheckpoint likewise
// covers both the spine kind and the official compact-checkpoint kind).
export function isCheckpointEntry(entry: SpanEntry): boolean {
  return isCardEntry(entry) || entry.role === "compactionSummary"
    || (entry.role === "assistant" && entry.text.includes("[Live Compact · 阶段折叠]") && /\[原文存档: fold:/.test(entry.text));
}

function itemType(entry: SpanEntry): CutItemType {
  if (entry.role === "toolResult") return "tool";
  if (entry.role === "user" || entry.role === "assistant" || entry.role === "system") return entry.role;
  return "other";
}

function toCardSpan(entry: SpanEntry, callSeqOf: Map<string, number>, midTurn = false): CardSpan {
  return {
    role: entry.role,
    text: entry.text,
    isError: entry.isError,
    command: entry.call?.command || "",
    name: entry.call?.name || "",
    toolCallId: entry.toolResultFor || undefined,
    turn: entry.turn ?? null,
    backgroundStart: entry.backgroundStart,
    seq: entry.seq,
    // 1.1.22: the paired call's own seq wins over the id map (which keeps
    // the first occurrence of a reused id).
    callSeq: entry.toolResultFor
      ? (entry.call?.seq ?? callSeqOf.get(entry.toolResultFor))
      : undefined,
    // 上游 1.1.20／1.1.22：结构化文件目标只在轮中卡片投影，且只在该结果有己方配对
    // 调用时附上；普通卡不报路径。
    filePath: midTurn && entry.toolResultFor && (entry.call?.seq !== undefined || callSeqOf.has(entry.toolResultFor))
      ? entry.call?.filePath
      : undefined,
  };
}

export interface SelectOptions {
  engine?: Engine;
  totalTokens?: number;
  drain?: boolean;
  /** Proma #54：禁止先切更靠后的长读轮，让左侧大段未压缩历史永远留在卡片地板左边。 */
  monotonicFloor?: boolean;
  /**
   * Proma #56：卡片尺寸门（estimateFramed）可选的估算器注入。
   *
   * 上游用 plan.estimateTokens（CJK 只认 U+4E00..U+9FFF）；Proma 胶层有自己校准过的
   * 估算器（live-compact-token-estimator），逐条目 tokens 走的就是它，卡片尺寸门不
   * 应换回默认函数。不传时保持上游行为。
   */
  estimate?: (text: string) => number;
  /**
   * Proma #59：窗口左侧已有历史的全量 token 基数。
   *
   * 宿主在截断过的窗口上调用本函数时（Proma 胶层为了跳过未信任边界会 `work.slice(windowStart)`），
   * `prefixOf` 只能看到窗口内的左侧 tokens；当候选起点正好是窗口首条时 prefix 会被算成 0，
   * 于是 `cardSavesEnough` 的 drain 1% 门与 `Chunk.prefix` 都会被放宽成「左侧无历史」。
   * 传入本基数后，`prefixOf` 从它起算，算法内部所有 prefix 门与返回的 `Chunk.prefix`
   * 都是全量口径。缺省 0，保持上游逐值行为。
   */
  prefixBase?: number;
  /**
   * Proma #60：窗口左侧「未压缩普通历史」的 token 基数（单调地板用）。
   *
   * 与 `prefixBase` 不同：只算窗口左侧**最新 checkpoint 之后**的非 checkpoint tokens，
   * 且与算法 `first` 一致地跳过数组首条的 system 条目。宿主在截断窗口上调用时必须传它，
   * 否则 `hasLargeLeftUncompacted` 只能看到窗口，数万 token 的陈旧历史会被判成「左侧没有
   * 未压缩历史」，#54 的单调地板在右移窗口里失效。
   *
   * 窗口内存在 checkpoint（`floorCard >= 0`）时本基数被忽略：那段历史窗口里已经看得见，
   * 再从左侧叠加就会双计，算法改为从窗口内那张卡之后重新累加。
   *
   * 缺省 0，保持上游/旧行为。
   */
  leftUncompactedBase?: number;
  /**
   * 上游 1.1.20 轮中选段（PORTING.md #64）：步骤边界（同一次 run 内、下一次模型请求前）
   * 的一次单刀评估。保留轮含长读轮、最新轮须恰结束于可见尾、禁用长读抢占与多窗口规划；
   * 成本门 `midTurnSkipReason` 由胶层在最终卡片上核验。
   */
  midTurn?: boolean;
  /** 轮中卡片相对路径标签用的会话工作目录；只在 midTurn 趟透传给 buildCard。 */
  cwd?: string;
}

// 上游 1.1.20 轮中预算常量（侧上游 index.js；每 run 预算状态由胶层持有）。
export const MID_TURN_WINDOW = 48;
export const MID_TURN_STEP_GAP = 4;
export const MID_TURN_MIN_GAIN = 8000;
export const MID_TURN_MAX_CUTS = 6;
export const MID_TURN_REWRITE_LIMIT = 96000;
export const MID_TURN_PREFIX_FLOOR = 16000;
export const MID_TURN_REPEAT_GAIN = 20000;

/**
 * 轮中单刀成本门（上游 1.1.20，PORTING.md #64）。
 *
 * 单刀按保留前缀之后的整个后缀计费（与 drain 统计同口径）；返回拒绝原因或 null。
 * 高压力下仍保留硬性收益/重写栏，前缀与重复刀加价优先在高压下放宽。
 * `urgentTokens` 由胶层显式传 `thresholds.urgentTokens`（2026-12-20 用户拍板；
 * 缺省保持上游 URGENT_TOKENS=48000 兼容包内/上游测试）。其余绝对值常量保持上游值，
 * 理由见 PORTING.md #64。
 */
export function midTurnSkipReason(
  chunk: { tokens: number; prefix: number; todoSplit?: boolean },
  total: number,
  framed: number,
  spent: number,
  urgentTokens: number = URGENT_TOKENS,
): string | null {
  const saved = chunk.tokens - framed;
  const rewrite = Math.max(0, total - saved - chunk.prefix);
  if (![total, chunk.tokens, chunk.prefix, framed, spent, saved, rewrite, urgentTokens].every(Number.isFinite) ||
      urgentTokens <= 0 || framed <= 0 || chunk.prefix < 0 || chunk.prefix + chunk.tokens > total) return "invalid-estimate";
  if (saved < MID_TURN_MIN_GAIN) return "low-gain";
  if (rewrite > saved) return "rewrite-cost";
  if (spent + rewrite > MID_TURN_REWRITE_LIMIT) return "rewrite-budget";
  // Avoid replacing most of a warm prompt to make a marginal cut. As
  // pressure rises, relax the prefix guard first, then the extra gain
  // for repeat cuts.
  if (total < urgentTokens + MID_TURN_PREFIX_FLOOR &&
      (chunk.prefix < MID_TURN_PREFIX_FLOOR || chunk.prefix * 2 < rewrite * 3)) return "cache-prefix";
  if (spent > 0 && total < urgentTokens + 2 * MID_TURN_PREFIX_FLOOR &&
      saved < MID_TURN_REPEAT_GAIN) return "repeat-gain";
  // 1.1.23：同一份计划可能被拆成两片都勉强可切。热提示上给重写估算再留一张卡片大小的
  // 余量；到达高压线后仍按普通硬预算放行。urgentTokens 用入参（PORTING #64/#68）。
  if (chunk.todoSplit && total < urgentTokens + MID_TURN_PREFIX_FLOOR &&
      saved - rewrite < framed) return "todo-rewrite-margin";
  return null;
}

// 1.1.23（上游 visibleTodoUpdates）：todo_write 整表替换计划，结果只报计数，因此最近一次
// 成功且未完成的清单必须原样留在它所处的 assistant 角色里。结果在当前面上自后向前配对，
// 绝不按会话级（可能重用的）调用 id：倒序扫描时每条结果配最近一条同 id 的先行调用，随后
// 从表中删去。成功更新在 todos 非数组（形态未知，按上游保守处理）或任一项 status 非
// completed 时算未完成（open）；清空（空数组）或全部完成算关闭。最近一次更新 open 时扫描
// 立即停止——更早的更新不可能被保留它而重新露出来——否则返回全部更新（最新在前）。
export interface TodoUpdate { index: number; open: boolean }
export function visibleTodoUpdates(entries: SpanEntry[]): TodoUpdate[] {
  const updates: TodoUpdate[] = [];
  const results = new Map<string, boolean>();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.role === "toolResult" && entry.toolResultFor) {
      results.set(entry.toolResultFor, Boolean(entry.isError));
    }
    if (entry.role !== "assistant") continue;
    let updated = false;
    let open = false;
    for (const call of entry.calls ?? []) {
      if (!call.id) continue;
      const failed = results.get(call.id);
      results.delete(call.id);
      if (call.name !== "todo_write" || failed !== false) continue;
      const todos = call.todos;
      if (!Array.isArray(todos) || todos.some((item) => (item as { status?: unknown } | null)?.status !== "completed")) open = true;
      updated = true;
    }
    if (updated) {
      updates.push({ index: i, open });
      if (updates.length === 1 && open) break;
    }
  }
  return updates;
}

// 1.1.23（上游 protectedTodoIndex）：切段 [start, end] 不得移除的待办更新下标，或 -1。
// 最新更新落在切段内且自身 open，或切掉它（清空/完成替换）会露出切段之前更早的 open
// 清单时，该更新受保护。
export function protectedTodoIndex(updates: TodoUpdate[], start: number, end: number): number {
  const latest = updates[0];
  if (!latest || latest.index < start || latest.index > end) return -1;
  if (latest.open || updates.find((update) => update.index < start)?.open) return latest.index;
  return -1;
}

export function selectNewestChunk(entries: SpanEntry[], opts: SelectOptions = {}): Chunk | null {
  if (entries.length === 0) return null;
  const engine: Engine = opts.engine ?? "cloud";
  // 1.1.23：动态系统段可能在轮中把 system 条目追加到中间。保护整个已准入前缀——地板
  // 是最后一条**带正文的** system 之后，不是首条（PORTING #68：Pi 1.10 把结构化提示
  // 差分也投影成 text 为空的 system 条目；把它当地板会冻结其前全部历史，已由真实
  // AgentSession 探针验证）。数组首条 system 仍按原有口径跳号。
  let first = entries[0].role === "system" ? 1 : 0;
  for (let i = entries.length - 1; i >= first; i -= 1) {
    if (entries[i].role === "system" && entries[i].text.trim() !== "") { first = i + 1; break; }
  }

  // Precompute tool-call / tool-result pairing maps once in O(N).
  const callIndex = new Map<string, number>();
  const resultIndex = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 1) {
    for (const callId of entries[i].toolCalls) {
      if (!callIndex.has(callId)) callIndex.set(callId, i);
    }
    const resultFor = entries[i].toolResultFor;
    if (resultFor) resultIndex.set(resultFor, i);
  }
  const balancedBeforeAt: boolean[] = new Array(entries.length);
  const openCalls = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const resultFor = entries[i].toolResultFor;
    balancedBeforeAt[i] = openCalls.size === 0 && !resultFor;
    for (const callId of entries[i].toolCalls) {
      const at = resultIndex.get(callId);
      if (at !== undefined && at > i) openCalls.add(callId);
    }
    if (resultFor) openCalls.delete(resultFor);
  }
  const isBalancedAfter = (spanStart: number, endIndex: number): boolean => {
    for (let i = spanStart; i <= endIndex; i += 1) {
      for (const callId of entries[i].toolCalls) {
        const at = resultIndex.get(callId);
        if (at === undefined || at > endIndex) return false;
      }
    }
    return true;
  };

  let end = entries.length - 1;
  // 1.1.0: the newest checkpoint is the floor. No walk below may cross
  // it — a cut ending at or left of it would rewrite the cached prefix.
  let floorCard = -1;
  for (let index = first; index <= end; index += 1) {
    if (isCheckpointEntry(entries[index])) floorCard = index;
  }
  while (end >= first) {
    if (floorCard >= 0 && end <= floorCard) return null;
    const entry = entries[end];
    const shortTail = entry.role === "assistant" || (entry.role === "user" && entry.tokens < 400);
    if (!shortTail) break;
    end -= 1;
  }
  if (floorCard >= 0 && end <= floorCard) return null;
  while (end >= first && !isBalancedAfter(first, end)) end -= 1;

  // Reserve the newest finished tool rounds: the cut ends before them.
  // 1.0.9+: all KEEP_ROUNDS newest non-long-read rounds stay verbatim
  // regardless of their combined token total (KEEP_ROUND_TOKENS is only
  // the drain rail). 1.1.1: a tool result from a `read` call at >= CHUNK_MIN
  // marks its round as a long-read round; keptToolRounds drops those from
  // the reservation and the round is tried as its own cut below.
  const visible: (RoundEvent & { index: number })[] = [];
  for (let index = first; index <= end; index += 1) {
    visible.push({
      index,
      type: entries[index].role === "toolResult" ? "tool" : "other",
      toolCalls: entries[index].toolCalls.length,
      longRead:
        entries[index].role === "toolResult" &&
        entries[index].call?.name === "read" &&
        entries[index].tokens >= CHUNK_MIN,
      checkpoint: isCheckpointEntry(entries[index]),
    });
  }
  const floorVisible = visible.reduce((found, item, index) => (item.checkpoint ? index : found), -1);
  const toolRounds = finishedToolRounds(visible);
  // 1.1.20 mid-turn: a request in the same run has not seen the newest
  // tool results yet, so long reads stay in the protected tail (unlike
  // the turn-end policy), and the newest round must end exactly at the
  // visible tail — a trailing user entry or an unfinished pair waits
  // for the turn-end pass instead.
  const rounds = opts.midTurn === true
    ? toolRounds.filter((round) => round.start > floorVisible).slice(-KEEP_ROUNDS)
    : keptToolRounds(visible, KEEP_ROUNDS, floorVisible);
  if (opts.midTurn === true && (rounds.length === 0 || rounds[rounds.length - 1].end !== visible.length - 1)) {
    return null;
  }
  const newestLong = opts.midTurn === true
    ? null
    : [...toolRounds].reverse().find((round) => roundHasLongRead(visible, round));
  const span = rounds.length ? { start: rounds[0].start, end: rounds[rounds.length - 1].end } : null;
  const cutEnd = span ? reservedCutEnd(visible[span.start].index, first) : null;
  if (span && cutEnd === null) return null;
  if (cutEnd !== null && span) {
    end = cutEnd;
    while (end >= first && entries[end].role === "user" && !(floorCard >= 0 && end - 1 <= floorCard)) end -= 1;
    if (floorCard >= 0 && end <= floorCard) return null;
    if (isCheckpointEntry(entries[end])) return null;
    while (end >= first && !isBalancedAfter(first, end)) {
      if (floorCard >= 0 && end - 1 <= floorCard) return null;
      end -= 1;
    }
    if (floorCard >= 0 && end <= floorCard) return null;
  }
  // Settled upstream on issue #19: when the reservation's cutEnd lands
  // on the floor card, the checks above return null before the long-read
  // span below is tried. That is intentional — never reach across a card
  // for one long read; the kept window slides right next turn and the
  // round becomes a candidate then.
  const longSpan =
    newestLong && visible[newestLong.start].index > floorCard
      ? { start: visible[newestLong.start].index, end: visible[newestLong.end].index }
      : null;
  if (!longSpan && (end < first || isCheckpointEntry(entries[end]))) return null;
  const maxEnd = end;

  const items: CutItem[] = entries.map((entry, index) => ({
    type: itemType(entry),
    tokens: entry.tokens,
    // 1.1.8 classification, Pi mapping (PORTING.md #38): Pi has no
    // validated plugin-notice producer, so every user entry is an
    // untrusted genuine boundary for the cloud fallback. 1.1.13 (#69)
    // does not change this mapping — see PORTING.md #50.
    untrustedNotice: entry.role === "user",
    checkpoint: isCheckpointEntry(entry),
    balancedBefore: balancedBeforeAt[index],
    balancedAfter: isBalancedAfter(first, index),
  }));
  const cutOptions = {
    engine,
    chunkMin: CHUNK_MIN,
    chunkMax: CHUNK_MAX,
    pointerMax: POINTER_TOKENS,
    maxEnd,
    totalTokens: opts.totalTokens,
    drain: opts.drain,
    urgentTokens: URGENT_TOKENS,
  };
  const callSeqOf = new Map<string, number>();
  for (const entry of entries) {
    for (const callId of entry.toolCalls) {
      if (!callSeqOf.has(callId)) callSeqOf.set(callId, entry.seq);
    }
  }
  const spanText = (a: number, b: number) => entries.slice(a, b + 1).map((e) => e.text).join("\n");
  const liveText = (a: number, b: number) =>
    entries.filter((_, i) => i < a || i > b).map((e) => e.text).join("\n");
  const spanObjs = (a: number, b: number) => entries.slice(a, b + 1).map((e) => toCardSpan(e, callSeqOf, opts.midTurn === true));
  const sumTokens = (a: number, b: number) => {
    let total = 0;
    for (let i = a; i <= b; i += 1) total += entries[i].tokens;
    return total;
  };
  const afterOf = (at: number) => {
    let after = 0;
    for (let i = at + 1; i < entries.length; i += 1) after += entries[i].tokens;
    return after;
  };
  // 1.1.7: keptTokens must describe retained rounds to the right of the
  // actual cut. A long-read cut can be newer than the rounds the
  // reservation selected; counting those older rounds made
  // tailBeyondKept negative in the caller and disabled the tail guard.
  const keptTokensAfter = (cutEndIndex: number): number => {
    let total = 0;
    for (const round of rounds) {
      const roundStart = visible[round.start]?.index;
      const roundEnd = visible[round.end]?.index;
      if (roundStart === undefined || roundEnd === undefined || roundStart <= cutEndIndex) continue;
      for (let index = roundStart; index <= roundEnd; index += 1) total += entries[index].tokens;
    }
    return total;
  };

  let longPicked: CutPick | null = null;
  if (longSpan) {
    const candidate = cutLongReadRound(items, longSpan.start, longSpan.end, cutOptions);
    if (candidate && candidate.start >= longSpan.start && candidate.end <= longSpan.end) {
      longPicked = candidate;
    }
  }
  let ordinaryPicked: CutPick | null = null;
  if (maxEnd >= first && !isCheckpointEntry(entries[maxEnd])) {
    ordinaryPicked = selectCutIndexes(items, cutOptions);
  }

  // 1.1.19: candidate evaluation gained a size gate and a recovery
  // path. The framed-card estimate reuses the port's estimator over the
  // card text (upstream measures the whole checkpoint message through
  // its host token meter). The estimator is `opts.estimate` when the host
  // injects one — PORTING.md #56. A card that does not shrink
  // its span (or, in a drain with a retained prefix, saves under 1%) is
  // rejected as not-smaller, but the evaluated chunk is stashed on the
  // meta object: if nothing else in the pass produces a cut, the
  // stashed chunk is returned and the caller's own card-size gate stops
  // there, mirroring upstream's commit-time refusal.
  const CARD_DRAIN_ALLOWANCE = 2400;
  // Proma #56：卡片尺寸门的估算器。默认就是上游 estimateTokens；胶层可以传自己
  // 校准过的估算器（例如 CJK 校准版），保持「选段里所有估算同一个来源」这个不变量。
  const estimate = opts.estimate ?? estimateTokens;
  // Proma #59：窗口左侧已有历史的基数。缺省 0 时与上游逐值一致。
  const prefixBase = typeof opts.prefixBase === 'number' && Number.isFinite(opts.prefixBase) && opts.prefixBase > 0
    ? opts.prefixBase
    : 0;
  const prefixOf = (at: number): number => {
    let prefix = prefixBase;
    for (let i = 0; i < at; i += 1) prefix += entries[i].tokens;
    return prefix;
  };
  // Proma #60：窗口左侧未压缩量的基数（只算 checkpoint 之后、非 checkpoint 的 tokens）。
  const leftUncompactedBase = typeof opts.leftUncompactedBase === 'number'
    && Number.isFinite(opts.leftUncompactedBase) && opts.leftUncompactedBase > 0
    ? opts.leftUncompactedBase
    : 0;
  // Proma #54：长读轮左侧「大面积未压缩普通历史」的阈值与扫描。
  const leftFreezeLimit = Math.max(CHUNK_MIN * 4, 8000);
  const hasLargeLeftUncompacted = (candidateStart: number): boolean => {
    if (!opts.monotonicFloor) return false;
    // #60：窗口里有 checkpoint 时，未压缩量必须从那张卡之后重新计——那段历史窗口内已经
    // 看得见，再从左侧基数叠加会双计。扫描起点与 `first` 的 system 排除保持上游口径。
    let leftUncompactedTokens = floorCard >= 0 ? 0 : leftUncompactedBase;
    if (leftUncompactedTokens >= leftFreezeLimit) return true;
    const scanStart = Math.max(first, floorCard + 1);
    for (let i = scanStart; i < candidateStart; i += 1) {
      if (!isCheckpointEntry(entries[i])) leftUncompactedTokens += entries[i].tokens;
      if (leftUncompactedTokens >= leftFreezeLimit) return true;
    }
    return false;
  };
  // Proma #54：1.1.19 的右裁（card-guided right-trimming）能把「普通候选被否决后
  // 的裁剪段」直接落在长读轮起点上，此时它不是长读刀，却同样会把左侧未压缩历史
  // 锁在卡片地板左边。所以地板门按「切段起点」判定，而不只看 usedLongCut。
  const monotonicFloorBlocked = (startIndex: number): boolean => {
    if (!opts.monotonicFloor || !longSpan) return false;
    if (startIndex < longSpan.start) return false;
    return hasLargeLeftUncompacted(startIndex);
  };
  // Proma #56：卡片尺寸门默认用上游 estimateTokens，可被 opts.estimate 替换（见上）。
  const estimateFramed = (cardText: string): number => estimate(cardText);
  const cardSavesEnough = (cardText: string, spanTok: number, prefixTok: number, requireSizeCheck = false): boolean => {
    void requireSizeCheck;
    const framed = estimateFramed(cardText);
    if (!Number.isFinite(framed)) return true;
    if (framed >= spanTok) return false;
    if (cutOptions.drain === true && prefixTok > 0) {
      const minSaved = Math.ceil(spanTok * 0.01);
      if (spanTok - framed < minSaved) return false;
    }
    return true;
  };
  const netSavedOf = (spanTok: number, cardText: string): number => {
    const framed = estimateFramed(cardText);
    return Number.isFinite(framed)
      ? Math.max(0, spanTok - framed)
      : Math.max(0, spanTok - CARD_DRAIN_ALLOWANCE);
  };
  const nonUserGainBetween = (spanStart: number, spanEnd: number): number => {
    let gain = 0;
    for (let index = spanStart; index <= spanEnd; index += 1) {
      const item = items[index];
      if (item && item.type !== "user" && item.type !== "system") gain += item.tokens || 0;
    }
    return gain;
  };
  const buildEvaluatedChunk = (spanStart: number, spanEnd: number, card: Card, isPointerOnly: boolean): Chunk => ({
    start: spanStart,
    end: spanEnd,
    tokens: sumTokens(spanStart, spanEnd),
    after: afterOf(spanEnd),
    keptTokens: keptTokensAfter(spanEnd),
    card,
    prefix: prefixOf(spanStart),
    pointerOnly: isPointerOnly ? true : undefined,
  });

  interface EvalMeta {
    nextSearchEnd?: number;
    trimmed?: boolean;
    nonShrinkingChunk?: Chunk | null;
  }
  interface EvalOptions {
    requireSizeCheck?: boolean;
    meta?: EvalMeta | null;
    // 1.1.23：调用方自选的左界（待办缩段传该侧自己的起点，对应上游 evaluateCandidate 的
    // minStart）；向左扩张与右裁都不得越过它。
    minStart?: number;
  }

  const evaluate = (picked: CutPick, usedLongCut: boolean, evalOpts: EvalOptions = {}): Chunk | null => {
    const { requireSizeCheck = false, meta = null, minStart: evalMinStart } = evalOpts;
    if (picked.start < first) return null;
    if (meta) meta.nextSearchEnd = picked.start - 1;
    // Proma #54（迁移到 1.1.19 的 evaluate 路径）：普通段被拒切或偏小时，若直接切
    // 更靠后的长读轮，新卡会成为 floorCard，把它左侧未压缩的历史永久冻结到官方压缩。
    // 长读刀与普通刀/右裁四条出口统一走 monotonicFloorBlocked(start)。
    if (picked.pointerOnly) {
      const resultAt = picked.end;
      const callId = entries[resultAt].toolResultFor;
      if (!callId) return null;
      const pairStart = callIndex.get(callId);
      if (pairStart === undefined || pairStart > resultAt) return null;
      // 1.1.23：指针配对不得从系统地板之后起跳。
      if (pairStart < first) return null;
      if (meta) meta.nextSearchEnd = pairStart - 1;
      // 1.1.18 (#91): the pointer span closes forward over the rest of
      // its tool pair (parallel calls share one assistant entry, so the
      // oversized result's pair may end past picked.end), bounded by
      // the long-read span or the reserved end.
      let pairEnd = resultAt;
      const baseMaxEnd = usedLongCut && longSpan ? longSpan.end : maxEnd;
      const maxPairEnd = Math.min(baseMaxEnd, items.length - 1);
      while (pairEnd < maxPairEnd && items[pairEnd].balancedAfter === false) {
        pairEnd += 1;
      }
      if (items[pairEnd].balancedAfter === false) return null;
      if (usedLongCut && longSpan && (pairStart < longSpan.start || pairEnd > longSpan.end)) return null;
      if (!pointerSpanAllowed(items, pairStart, pairEnd, engine)) return null;
      if (!balancedBeforeAt[pairStart]) return null;
      if (meta) meta.nextSearchEnd = pairStart - 1;
      // 1.1.5 (#33): any identified failed tool result inside the pointer
      // span vetoes pointer-only; its diagnostics must go through buildCard.
      for (let i = pairStart; i <= pairEnd; i += 1) {
        if (entries[i].role === "toolResult" && isToolFailure(entries[i].text, entries[i].isError)) return null;
      }
      const text = `${MARK}\n${pointerOnlyText(spanObjs(pairStart, pairEnd))}`;
      const card: Card = {
        ok: true,
        failureDiagnosticsComplete: true,
        scope: TRUNK_SCOPE,
        hardLines: [],
        hardFacts: [],
        missingFacts: [],
        hardCount: 0,
        omittedHard: 0,
        deferred: 0,
        missing: [],
        omittedOrdinaryToolLines: 0,
        uncovered: "",
        keptChars: text.length,
        needsBackup: false,
        text,
      };
      const tokens = sumTokens(pairStart, pairEnd);
      const prefix = prefixOf(pairStart);
      if (monotonicFloorBlocked(pairStart)) return null;
      if (!cardSavesEnough(card.text, tokens, prefix, requireSizeCheck)) {
        if (meta && !requireSizeCheck) {
          meta.nonShrinkingChunk = buildEvaluatedChunk(pairStart, pairEnd, card, true);
        }
        return null;
      }
      return buildEvaluatedChunk(pairStart, pairEnd, card, true);
    }

    if (usedLongCut && longSpan && (picked.start < longSpan.start || picked.end > longSpan.end)) return null;
    const candidateEnd = picked.end;
    if (items[candidateEnd].balancedAfter === false) return null;

    // 1.1.9 low-water expansion (restores the 1.0.6 rule), reshaped by
    // 1.1.19: the left bound is now the newest checkpoint in the item
    // list or the long-read span's start, and the card built during
    // expansion is reused when the final start is the furthest one
    // reached (furthestExpanded guard).
    const boundaryFloor = items.reduce((found, item, index) => (item.checkpoint ? index : found), -1);
    const minAllowedStart = Math.max(first, boundaryFloor + 1, usedLongCut && longSpan ? longSpan.start : first, evalMinStart ?? first);
    const buildCardFor = (spanStart: number): Card =>
      buildCard(spanText(spanStart, candidateEnd), liveText(spanStart, candidateEnd), spanObjs(spanStart, candidateEnd), { midTurn: opts.midTurn === true, cwd: opts.midTurn === true ? opts.cwd : undefined });
    let start = picked.start;
    let card = buildCardFor(start);
    if (card.ok === true) {
      let expandedStart = start;
      let expandedCard = card;
      let expandedTokens = sumTokens(expandedStart, candidateEnd);
      while (expandedStart > minAllowedStart) {
        const previous = expandedStart - 1;
        if (isCheckpointEntry(entries[previous])) break;
        if (entries[previous].role === "user") break;
        if (entries[previous].role === "system") break;
        const nextTokens = expandedTokens + entries[previous].tokens;
        if (nextTokens > CHUNK_MAX) break;
        const trialCard = buildCardFor(previous);
        if (trialCard.ok !== true) break;
        expandedStart = previous;
        expandedTokens = nextTokens;
        expandedCard = trialCard;
      }
      const furthestExpanded = expandedStart;
      while (expandedStart <= candidateEnd && !balancedBeforeAt[expandedStart]) {
        expandedTokens -= entries[expandedStart].tokens;
        expandedStart += 1;
      }
      if (expandedStart > candidateEnd) return null;
      if (expandedStart !== start) {
        card = expandedStart === furthestExpanded ? expandedCard : buildCardFor(expandedStart);
        start = expandedStart;
      }
      if (card.ok !== true) return null;
      if (meta) meta.nextSearchEnd = start - 1;
      const tokens = sumTokens(start, candidateEnd);
      const prefix = prefixOf(start);
      if (monotonicFloorBlocked(start)) return null;
      if (!cardSavesEnough(card.text, tokens, prefix, requireSizeCheck)) {
        if (meta && !requireSizeCheck) {
          meta.nonShrinkingChunk = buildEvaluatedChunk(start, candidateEnd, card, false);
        }
        return null;
      }
      return buildEvaluatedChunk(start, candidateEnd, card, false);
    }

    // 1.1.19 card-guided right-trimming: the full span's card is vetoed
    // (an older failed diagnostic or unresolved decision inside it),
    // so binary-search the balanced start boundaries for the widest
    // start whose card passes, then walk down for the longest suffix
    // that still clears chunkMin, chunkMax and the size gate — the
    // older blocker stays verbatim instead of vetoing the whole cut.
    const lowerLimit = Math.max(picked.start, minAllowedStart - 1);
    const allStarts: number[] = [];
    for (let idx = candidateEnd; idx > lowerLimit; idx -= 1) {
      if (!balancedBeforeAt[idx]) continue;
      if (!pointerSpanAllowed(items, idx, candidateEnd, engine)) continue;
      allStarts.push(idx);
    }
    if (!allStarts.length) {
      if (meta) meta.nextSearchEnd = picked.start - 1;
      return null;
    }
    const cardCache = new Map<number, Card>();
    const cardAt = (idx: number): Card => {
      let cached = cardCache.get(idx);
      if (!cached) {
        cached = buildCardFor(idx);
        cardCache.set(idx, cached);
      }
      return cached;
    };
    if (cardAt(allStarts[0]).ok !== true) {
      if (meta) meta.nextSearchEnd = allStarts[0] - 1;
      return null;
    }
    let lo = 0;
    let hi = allStarts.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cardAt(allStarts[mid]).ok === true) lo = mid;
      else hi = mid;
    }
    const widestOkStart = allStarts[lo];
    let sawNonShrinkingTrim = false;
    for (let cursor = lo; cursor >= 0; cursor -= 1) {
      const idx = allStarts[cursor];
      if (entries[idx].role === "user") continue;
      const trimmedGain = nonUserGainBetween(idx, candidateEnd);
      if (trimmedGain < CHUNK_MIN) break;
      const trimmedTokens = sumTokens(idx, candidateEnd);
      if (trimmedTokens > CHUNK_MAX) continue;
      const trimmedCard = cardAt(idx);
      if (trimmedCard.ok !== true) continue;
      if (monotonicFloorBlocked(idx)) continue;
      const trimmedPrefix = prefixOf(idx);
      if (!cardSavesEnough(trimmedCard.text, trimmedTokens, trimmedPrefix, true)) {
        sawNonShrinkingTrim = true;
        continue;
      }
      if (meta) {
        meta.trimmed = true;
        meta.nextSearchEnd = idx - 1;
      }
      return buildEvaluatedChunk(idx, candidateEnd, trimmedCard, false);
    }
    void sawNonShrinkingTrim;
    if (meta) meta.nextSearchEnd = widestOkStart - 1;
    return null;
  };

  // 1.1.19 multi-window ordinary drain: one selection pass now plans
  // up to 8 ordinary windows leftward from the reserved end (48 steps),
  // accumulating each window's net saving, so the pass can tell whether
  // the planned cuts actually reach the keep rail. Only the oldest
  // planned window is returned (packed forward over its neighbours
  // when that saves at least as much); the caller's next pass re-plans
  // from the new state. After the first window lands, later windows in
  // the same pass stay inside the active user phase — the search floor
  // locks to just after the newest user entry before that window.
  interface WindowEntry {
    chunk: Chunk;
    startIndex: number;
    endIndex: number;
    saved: number;
  }
  const draining = cutOptions.drain === true ||
    (typeof cutOptions.totalTokens === "number" && cutOptions.totalTokens >= URGENT_TOKENS);
  const trimOldestWindowToDeficit = (entry: WindowEntry, deficitSaved: number): WindowEntry => {
    if (!entry || entry.chunk.pointerOnly || deficitSaved <= 0) return entry;
    const currentSaved = netSavedOf(entry.chunk.tokens, entry.chunk.card.text);
    if (deficitSaved >= currentSaved) return entry;
    const wStart = entry.startIndex;
    const wEnd = entry.endIndex;
    let runningTokens = 0;
    let runningGain = 0;
    for (let idx = wEnd; idx > wStart; idx -= 1) {
      runningTokens += items[idx].tokens || 0;
      if (items[idx].type !== "user" && items[idx].type !== "system") runningGain += items[idx].tokens || 0;
      if (runningTokens < deficitSaved || runningGain < CHUNK_MIN) continue;
      if (entries[idx].role === "user") continue;
      if (!balancedBeforeAt[idx]) continue;
      if (!pointerSpanAllowed(items, idx, wEnd, engine)) continue;
      const trimmedCard = buildCard(spanText(idx, wEnd), liveText(idx, wEnd), spanObjs(idx, wEnd), { midTurn: opts.midTurn === true, cwd: opts.midTurn === true ? opts.cwd : undefined });
      if (trimmedCard.ok !== true) continue;
      if (monotonicFloorBlocked(idx)) continue;
      const prefix = prefixOf(idx);
      if (!cardSavesEnough(trimmedCard.text, runningTokens, prefix, true)) continue;
      const trimmedSaved = netSavedOf(runningTokens, trimmedCard.text);
      if (trimmedSaved < deficitSaved) continue;
      return {
        chunk: buildEvaluatedChunk(idx, wEnd, trimmedCard, false),
        startIndex: idx,
        endIndex: wEnd,
        saved: trimmedSaved,
      };
    }
    return entry;
  };
  const packOldestWindowForward = (entry: WindowEntry, maxPackEnd: number): WindowEntry => {
    if (!entry || entry.chunk.pointerOnly) return entry;
    const wStart = entry.startIndex;
    let bestEnd = entry.endIndex;
    let bestCard = entry.chunk.card;
    let bestSaved = entry.saved;
    let runningTokens = entry.chunk.tokens;
    for (let idx = bestEnd + 1; idx <= maxPackEnd; idx += 1) {
      if (isCheckpointEntry(entries[idx])) break;
      if (entries[idx].role === "user") break;
      runningTokens += items[idx].tokens || 0;
      if (runningTokens > CHUNK_MAX) break;
      if (items[idx].balancedAfter === false) continue;
      if (!pointerSpanAllowed(items, wStart, idx, engine)) break;
      const packedCard = buildCard(spanText(wStart, idx), liveText(wStart, idx), spanObjs(wStart, idx), { midTurn: opts.midTurn === true, cwd: opts.midTurn === true ? opts.cwd : undefined });
      if (packedCard.ok !== true) break;
      if (!cardSavesEnough(packedCard.text, runningTokens, entry.chunk.prefix, true)) continue;
      const packedSaved = netSavedOf(runningTokens, packedCard.text);
      if (packedSaved < bestSaved) continue;
      bestEnd = idx;
      bestCard = packedCard;
      bestSaved = packedSaved;
    }
    if (bestEnd === entry.endIndex) return entry;
    const packedChunk = buildEvaluatedChunk(wStart, bestEnd, bestCard, false);
    return {
      chunk: packedChunk,
      startIndex: wStart,
      endIndex: bestEnd,
      saved: netSavedOf(packedChunk.tokens, packedChunk.card.text),
    };
  };
  let untrimmedNonShrinkingFallback: Chunk | null = null;
  const resolveOrdinaryWindow = (): WindowEntry | null => {
    if (maxEnd < first || isCheckpointEntry(entries[maxEnd])) return null;
    const planned: WindowEntry[] = [];
    let accumulatedSaved = 0;
    let searchEnd = maxEnd;
    let minSearchStart = Math.max(first, floorCard + 1);
    const MAX_ORDINARY_WINDOWS = 8;
    const MAX_ORDINARY_STEPS = 48;
    for (let step = 0;
         step < MAX_ORDINARY_STEPS && planned.length < MAX_ORDINARY_WINDOWS && searchEnd >= minSearchStart;
         step += 1) {
      const picked = step === 0 && searchEnd === maxEnd && (!ordinaryPicked || ordinaryPicked.start >= minSearchStart)
        ? ordinaryPicked
        : selectCutIndexes(items, { ...cutOptions, minStart: minSearchStart, maxEnd: searchEnd });
      if (!picked) break;
      const meta: EvalMeta = { nextSearchEnd: picked.start - 1, trimmed: false, nonShrinkingChunk: null };
      const chunk = evaluate(picked, false, { requireSizeCheck: step > 0, meta });
      if (!chunk && step === 0 && !meta.trimmed && meta.nonShrinkingChunk && !untrimmedNonShrinkingFallback) {
        untrimmedNonShrinkingFallback = meta.nonShrinkingChunk;
      }
      if (chunk) {
        const startIndex = chunk.start;
        if (planned.length > 0 && startIndex < minSearchStart) break;
        const endIndex = chunk.end;
        const saved = netSavedOf(chunk.tokens, chunk.card.text);
        const entry: WindowEntry = { chunk, startIndex, endIndex, saved };
        const prevAccumulatedSaved = accumulatedSaved;
        planned.push(entry);
        accumulatedSaved += saved;
        if (planned.length === 1) {
          // Once the active user phase yields a valid cut, multi-window
          // drain stays inside that user phase instead of crossing
          // backward into an earlier user turn's cached prefix.
          let phaseUserFloor = -1;
          for (let idx = startIndex - 1; idx >= 0; idx -= 1) {
            if (entries[idx].role === "user") {
              phaseUserFloor = idx;
              break;
            }
          }
          minSearchStart = Math.max(minSearchStart, phaseUserFloor + 1);
        }
        // 1.1.20: a mid-turn commit takes one span only. Planning a
        // multi-cut drain here would pick an older span and invalidate
        // the newer cached suffix.
        const needsMoreDrain = opts.midTurn !== true && draining &&
          typeof cutOptions.totalTokens === "number" &&
          cutOptions.totalTokens - accumulatedSaved > KEEP_ROUND_TOKENS;
        if (!needsMoreDrain) {
          if (planned.length > 1 && draining && typeof cutOptions.totalTokens === "number") {
            const deficitSaved = cutOptions.totalTokens - KEEP_ROUND_TOKENS - prevAccumulatedSaved;
            planned[planned.length - 1] = trimOldestWindowToDeficit(entry, deficitSaved);
          }
          break;
        }
      }
      const nextEnd = Number.isInteger(meta.nextSearchEnd) ? Math.min(meta.nextSearchEnd as number, picked.end - 1) : picked.start - 1;
      if (nextEnd >= searchEnd || nextEnd < minSearchStart) break;
      searchEnd = nextEnd;
    }
    if (!planned.length) return null;
    const oldest = planned[planned.length - 1];
    return planned.length > 1 ? packOldestWindowForward(oldest, planned[0].endIndex) : oldest;
  };

  // 1.1.19 selection order (replacing the 1.1.9/1.1.12 candidate
  // list): the ordinary window is planned first; a long-read chunk
  // preempts it only when it saves more and either ends no later than
  // the ordinary window or finishes the drain by itself. If neither
  // produces a cut, a stashed non-shrinking chunk is returned as the
  // last resort and the caller's size gate refuses it there.
  const ordinaryEntry = resolveOrdinaryWindow();
  const longMeta: EvalMeta = { nonShrinkingChunk: null };
  const longChunk = longPicked
    ? evaluate(longPicked, true, { meta: longMeta })
    : null;
  let selected: Chunk | null = null;
  if (ordinaryEntry && longChunk) {
    const longSaved = netSavedOf(longChunk.tokens, longChunk.card.text);
    const longFinishesDrain = !(draining &&
      typeof cutOptions.totalTokens === "number" &&
      cutOptions.totalTokens - longSaved > KEEP_ROUND_TOKENS);
    selected = longSaved > ordinaryEntry.saved &&
        (longChunk.end <= ordinaryEntry.endIndex || longFinishesDrain)
      ? longChunk
      : ordinaryEntry.chunk;
  } else if (ordinaryEntry) {
    selected = ordinaryEntry.chunk;
  } else if (longChunk) {
    selected = longChunk;
  } else {
    selected = untrimmedNonShrinkingFallback || longMeta.nonShrinkingChunk;
  }
  if (!selected) return null;
  // 1.1.23 轮中待办保护（上游 selectOrdinary 对 pickOrdinary 的包装）：轮末选段不变。
  // 轮中切段覆盖受保护的待办更新时，只在它原本的窗口内缩段——用更早的 end 重跑选段可能
  // 把刀移进之前已缓存的前缀。承载待办调用的整个工具批次保持在一起；先试更靠后（更便宜）
  // 的后缀侧，再试较早的前缀侧。每一侧须过 chunkMin、指针许可、以该侧起点为左界且打开
  // 尺寸门评卡，并至少净省 MID_TURN_MIN_GAIN；成切的一侧标 todoSplit，成本门据此加收热提示
  // 余量。两侧都不行、指针刀、或待办不在任何已结束轮内：不切。
  if (opts.midTurn !== true) return selected;
  const todoUpdates = visibleTodoUpdates(entries);
  if (todoUpdates.length === 0) return selected;
  const todoIndex = protectedTodoIndex(todoUpdates, selected.start, selected.end);
  if (todoIndex < 0) return selected;
  if (selected.pointerOnly) return null;
  const group = toolRounds.find((round) => {
    const groupStart = visible[round.start]?.index;
    const groupEnd = visible[round.end]?.index;
    return groupStart !== undefined && groupEnd !== undefined && groupStart <= todoIndex && todoIndex <= groupEnd;
  });
  if (!group) return null;
  const groupStart = visible[group.start].index;
  const groupEnd = visible[group.end].index;
  const sides: [number, number][] = [
    [groupEnd + 1, selected.end],
    [selected.start, groupStart - 1],
  ];
  for (const [sideStart, sideEnd] of sides) {
    if (sideStart > sideEnd || nonUserGainBetween(sideStart, sideEnd) < CHUNK_MIN ||
        !pointerSpanAllowed(items, sideStart, sideEnd, engine)) continue;
    const part = evaluate(
      { start: sideStart, end: sideEnd, tokens: sumTokens(sideStart, sideEnd), gain: nonUserGainBetween(sideStart, sideEnd) },
      false,
      { requireSizeCheck: true, minStart: sideStart },
    );
    if (!part || part.start < sideStart || part.end > sideEnd) continue;
    if (protectedTodoIndex(todoUpdates, part.start, part.end) >= 0) continue;
    if (netSavedOf(part.tokens, part.card.text) < MID_TURN_MIN_GAIN) continue;
    return { ...part, todoSplit: true };
  }
  return null;
}
