import type { EventItem, PipelineResult } from '../types/contracts';
import { eventMessage, publicEventMessage, type ToolCall } from './activity';
import { kindLabel, stageLabel, toolLabel } from './labels';

export type RunTimelineTone = 'info' | 'pending' | 'running' | 'success' | 'partial' | 'error';
export type RunTimelineKind = 'status' | 'tool' | 'fulltext' | 'analysis' | 'report' | 'search' | 'selection' | 'ranking' | 'event';
export type RunAgent = 'main' | 'selector' | 'research';

export const runAgentInfo: Record<RunAgent, { name: string; responsibility: string }> = {
  main: { name: 'MainAgent', responsibility: '任务统筹' },
  selector: { name: 'Selector', responsibility: '论文筛选' },
  research: { name: 'Research Analyst', responsibility: '阅读与综合' },
};

export interface RunTimelineItem {
  id: string;
  kind: RunTimelineKind;
  title: string;
  summary: string;
  timestamp: string;
  timestampIsSnapshot: boolean;
  tone: RunTimelineTone;
  durationSeconds?: number;
  agent?: RunAgent;
  narrative?: string;
  paragraph?: string;
  hidden?: boolean;
  events: EventItem[];
  toolCall?: ToolCall;
}

export interface RunTimelineEventRow {
  key: string;
  event: EventItem;
}

interface EventGroup {
  key: string;
  events: EventItem[];
}

function dataOf(event?: EventItem): Record<string, unknown> {
  return event?.data && typeof event.data === 'object' ? event.data : {};
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function fulltextOperationKey(event: EventItem): string {
  if (event.stage !== 'fulltext_paper') return '';
  const data = dataOf(event);
  const paperId = stringValue(data.paper_id) || stringValue(data.title);
  return paperId ? JSON.stringify([paperId, stringValue(data.step)]) : '';
}

/** Keep repeated waiting updates in their original row without dropping source events. */
export function timelineEventRows(events: EventItem[]): RunTimelineEventRow[] {
  const rows: RunTimelineEventRow[] = [];
  const waitingRows = new Map<string, number>();
  for (const event of events) {
    const operation = fulltextOperationKey(event);
    const action = stringValue(dataOf(event).event);
    if (!operation || action !== 'waiting') {
      if (operation) waitingRows.delete(operation);
      rows.push({ key: `event:${event.seq}`, event });
      continue;
    }
    const existing = waitingRows.get(operation);
    if (existing === undefined) {
      waitingRows.set(operation, rows.length);
      rows.push({ key: `waiting:${operation}:${event.seq}`, event });
    } else {
      rows[existing] = { ...rows[existing], event };
    }
  }
  return rows;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function timelineEventTime(event: EventItem): string {
  const businessTime = stringValue(dataOf(event).time);
  return businessTime || event.timestamp;
}

function toolNameForEvent(event: EventItem): string {
  const data = dataOf(event);
  const explicit = stringValue(data.tool);
  if (explicit) return explicit;
  if (event.kind !== 'progress') return '';
  return /^调用 MCP 工具：([^\s]+)/.exec(eventMessage(event))?.[1]?.trim() ?? '';
}

function groupKey(event: EventItem): string {
  const data = dataOf(event);
  const stage = event.stage ?? stringValue(data.stage);
  const paperId = stringValue(data.paper_id) || stringValue(data.title) || 'batch';
  const tool = toolNameForEvent(event);
  if (event.kind === 'status') return 'status:runtime';
  if (tool && (stage === 'main_agent_tool_call' || event.kind === 'progress')) return `tool:${tool}`;
  if (stage === 'fulltext_paper' || stage === 'fulltexts') return 'fulltexts';
  if (stage === 'research_summarize') return `analysis:${paperId}`;
  if (stage === 'summarize') return 'analysis:batch';
  if (stage === 'search') return 'search';
  if (stage === 'selector' || stage === 'selection') return 'selection';
  if (stage === 'research_report' || stage === 'report') return 'report';
  if (stage === 'semantic_ranker') return 'ranking';
  return `event:${event.seq}`;
}

function kindForGroup(group: EventGroup): RunTimelineKind {
  if (group.key.startsWith('tool:')) return 'tool';
  if (group.key === 'fulltexts') return 'fulltext';
  if (group.key.startsWith('analysis:')) return 'analysis';
  if (group.key === 'report') return 'report';
  if (group.key === 'selection') return 'selection';
  if (group.key === 'ranking') return 'ranking';
  if (group.events.some(event => event.stage === 'search')) return 'search';
  if (group.events.some(event => event.stage === 'fulltexts')) return 'fulltext';
  if (group.events.some(event => event.stage === 'summarize')) return 'analysis';
  return group.events.some(event => event.kind === 'status') ? 'status' : 'event';
}

function agentForEvent(event: EventItem): RunAgent | undefined {
  const agent = stringValue(dataOf(event).agent);
  if (agent === 'llm_selector') return 'selector';
  if (agent === 'llm_research_analyst') return 'research';
  if (event.stage === 'main_agent_tool_call'
    || (event.kind === 'progress' && /^调用 MCP 工具：/.test(eventMessage(event)))) return 'main';
  if (event.stage === 'selector' || event.stage === 'selection') return 'selector';
  if (event.stage && ['research_summarize', 'research_report', 'summarize', 'report'].includes(event.stage)) return 'research';
  return undefined;
}

function agentForGroup(group: EventGroup, kind: RunTimelineKind): RunAgent | undefined {
  for (const event of group.events) {
    const agent = agentForEvent(event);
    if (agent) return agent;
  }
  if (kind === 'tool') return 'main';
  if (kind === 'selection') return 'selector';
  if (kind === 'analysis' || kind === 'report') return 'research';
  return undefined;
}

function titleForGroup(group: EventGroup, kind: RunTimelineKind): string {
  const latest = group.events.at(-1);
  if (latest?.stage === 'summarize') return '单篇分析汇总';
  if (kind === 'tool') return toolLabel(group.key.slice(5));
  if (kind === 'fulltext') return '下载与转换论文';
  if (kind === 'analysis') return '分析论文全文';
  if (kind === 'report') return '生成综合研究报告';
  if (kind === 'selection') return '筛选相关论文';
  if (kind === 'ranking') return '语义排序';
  const event = group.events.at(-1);
  if (event?.stage === 'search') return '检索与去重汇总';
  if (event?.stage === 'summarize') return '单篇分析汇总';
  if (event?.kind === 'execution_record') return '研究执行记录';
  if (event?.kind === 'status') return '任务状态';
  return event?.stage ? stageLabel(event.stage) : kindLabel(event?.kind);
}

function fallbackEventMessage(event: EventItem): string {
  const data = dataOf(event);
  const action = stringValue(data.event);
  const count = numberValue(data.candidate_count);
  if (event.stage === 'semantic_ranker' && action === 'start') return `开始对 ${count ?? '全部'} 篇候选进行语义排序。`;
  if (event.stage === 'selector' && action === 'start') return `开始评估 ${count ?? '候选'} 篇论文。`;
  if (event.stage === 'selector' && action === 'finish') {
    const selected = Array.isArray(data.selected_ids) ? data.selected_ids.length : 0;
    return `模型筛选完成，返回 ${selected} 篇论文。`;
  }
  if (event.stage === 'main_agent_tool_call') return `${toolLabel(stringValue(data.tool))}调用结束。`;
  return publicEventMessage(event) || (event.kind === 'trace' ? stageLabel(event.stage) : kindLabel(event.kind));
}

function toneForGroup(group: EventGroup, toolCall?: ToolCall, active = false): RunTimelineTone {
  if (group.events.some(event => event.kind === 'error' || event.stage === 'error'
    || stringValue(dataOf(event).status) === 'failed') || toolCall?.status === 'error' || toolCall?.error) return 'error';
  if (toolCall?.status === 'partial' || toolCall?.status === 'partial_success') return 'partial';
  for (const event of group.events) {
    const data = dataOf(event);
    const status = stringValue(data.status);
    const errors = Array.isArray(data.error_codes) ? data.error_codes : [];
    if (status === 'partial' || status === 'partial_success' || status === 'cancelled'
      || stringValue(data.event) === 'fallback' || data.fallback_reason || errors.length) return 'partial';
  }
  const last = group.events.at(-1);
  const data = dataOf(last);
  const action = stringValue(data.event);
  const status = stringValue(data.status);
  if (active && group.key.startsWith('tool:') && !toolCall
    && !group.events.some(event => event.stage === 'main_agent_tool_call')) return 'running';
  const historicalTransient = ['pending', 'queued', 'running', 'searching'].includes(status)
    || ['queued', 'start', 'waiting'].includes(action);
  if (group.events.every(event => event.kind === 'status') && historicalTransient) return 'info';
  if (!active && historicalTransient) return 'info';
  if (action === 'queued' || status === 'pending' || status === 'queued') return 'pending';
  if (action === 'start' || action === 'waiting' || status === 'running' || status === 'searching') return 'running';
  if (toolCall || action === 'finish' || ['completed', 'demo_completed', 'downloaded', 'converted', 'selected', 'searched', 'summarized', 'fulltexts_ready'].includes(status)) return 'success';
  return 'info';
}

function groupDuration(group: EventGroup, toolCall?: ToolCall): number | undefined {
  const explicit = toolCall?.duration_seconds ?? numberValue(dataOf(group.events.at(-1)).duration_seconds);
  if (explicit !== undefined) return explicit;
  if (group.events.length < 2) return undefined;
  const start = Date.parse(timelineEventTime(group.events[0]));
  const end = Date.parse(timelineEventTime(group.events.at(-1)!));
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : undefined;
}

function hasReadableReport(result?: PipelineResult | null): boolean {
  const report = result?.report;
  if (!report) return false;
  if (report.overview?.trim()) return true;
  const markdown = report.markdown?.trim() ?? '';
  // _save_report also persists a diagnostic Markdown file after model failure.
  // That file is not a readable research deliverable; retain legacy-body support.
  return Boolean(markdown && !/(?:^|\n)## 生成失败(?:\n|$)/.test(markdown)
    && !markdown.includes('未生成可读的综合正文。'));
}

function isTechnicalRunStatus(group: EventGroup, kind: RunTimelineKind): boolean {
  const latest = group.events.at(-1);
  return kind === 'event' && latest?.kind === 'progress' && !toolNameForEvent(latest)
    && /状态=[a-z_]+.*run_id=/i.test(eventMessage(latest));
}

function paragraphForGroup(group: EventGroup, kind: RunTimelineKind, result?: PipelineResult | null): string | undefined {
  if (kind !== 'event' || isTechnicalRunStatus(group, kind)) return undefined;
  const latest = group.events.at(-1);
  if (!latest) return undefined;
  if (latest.kind === 'execution_record') {
    if (hasReadableReport(result)) {
      if (result?.delivery_status === 'preliminary_notes') {
        return '研究报告已生成，可在下方阅读；内容基于当前可用材料，论文覆盖与证据限制见研究简报。';
      }
      return '研究报告已生成，可在下方阅读。';
    }
    return publicEventMessage(latest);
  }
  if (latest.kind !== 'progress' || toolNameForEvent(latest)) return undefined;
  return publicEventMessage(latest);
}

interface FulltextProgress {
  total: number;
  processed: number;
  complete: number;
  batchComplete: boolean;
  currentMessage: string;
}

function fulltextProgress(group: EventGroup): FulltextProgress {
  const paperIds = new Set<string>();
  const finalByPaper = new Map<string, EventItem>();
  let current: EventItem | undefined;
  let batchSuccesses: number | undefined;
  for (const event of group.events) {
    const data = dataOf(event);
    if (event.stage === 'fulltexts') {
      const count = numberValue(data.success_count);
      if (count !== undefined) batchSuccesses = count;
      continue;
    }
    if (event.stage !== 'fulltext_paper') continue;
    const paperId = stringValue(data.paper_id) || stringValue(data.title);
    if (paperId) paperIds.add(paperId);
    const action = stringValue(data.event);
    if (['queued', 'start', 'waiting'].includes(action)) current = event;
    if (action === 'finish' && stringValue(data.step) === 'fulltext' && paperId) {
      finalByPaper.set(paperId, event);
      if (current && (stringValue(dataOf(current).paper_id) || stringValue(dataOf(current).title)) === paperId) current = undefined;
    }
  }
  const completed = [...finalByPaper.values()].filter(event => dataOf(event).complete === true).length;
  const processed = finalByPaper.size || batchSuccesses || 0;
  return {
    total: paperIds.size || processed,
    processed,
    complete: finalByPaper.size ? completed : (batchSuccesses ?? 0),
    batchComplete: group.events.some(event => event.stage === 'fulltexts'),
    currentMessage: current ? publicEventMessage(current) : '',
  };
}

function fulltextSummary(progress: FulltextProgress, fallback: string): string {
  if (!progress.total) return fallback;
  if (progress.batchComplete) return `本批处理 ${progress.processed} 篇，${progress.complete} 篇全文就绪`;
  const prefix = progress.processed ? `已处理 ${progress.processed}/${progress.total} 篇` : `本批共 ${progress.total} 篇论文`;
  return progress.currentMessage ? `${prefix} · ${progress.currentMessage}` : `${prefix}，等待处理进度更新`;
}

function fulltextNarrative(progress: FulltextProgress): string | undefined {
  if (!progress.batchComplete) return undefined;
  if (!progress.processed) return '全文处理阶段已结束，本批没有可确认的全文材料。后续结果会明确说明这一限制。';
  if (progress.complete >= progress.processed) {
    return `已完成本批 ${progress.processed} 篇论文的下载与 Markdown 转换，全文材料均已就绪。接下来将基于这些全文展开逐篇分析。`;
  }
  if (progress.complete > 0) {
    return `本批完成 ${progress.processed} 篇论文的材料处理：${progress.complete} 篇形成完整全文，其余 ${progress.processed - progress.complete} 篇未形成完整全文，已保留实际取得的材料。后续分析将按实际可读范围展开，并在研究简报中说明覆盖限制。`;
  }
  return `本批 ${progress.processed} 篇论文均未形成完整全文，已保留实际取得的材料。后续将优先使用可读内容，并明确说明证据限制。`;
}

function makeItem(group: EventGroup, toolCalls: ToolCall[], fallbackTimestamp: string, active: boolean, result?: PipelineResult | null): RunTimelineItem {
  const kind = kindForGroup(group);
  const tool = kind === 'tool' ? group.key.slice(5) : '';
  const toolCall = tool ? toolCalls.find(call => call.tool === tool) : undefined;
  const sortedEvents = [...group.events].sort((left, right) => {
    const byTime = Date.parse(timelineEventTime(left)) - Date.parse(timelineEventTime(right));
    return Number.isFinite(byTime) && byTime !== 0 ? byTime : left.seq - right.seq;
  });
  const normalized = { ...group, events: sortedEvents };
  const last = sortedEvents.at(-1)!;
  const fulltext = kind === 'fulltext' ? fulltextProgress(normalized) : undefined;
  const paragraph = paragraphForGroup(normalized, kind, result);
  const fallbackSummary = fallbackEventMessage(last);
  const reportDelivered = hasReadableReport(result)
    && ['completed', 'demo_completed', 'partial_success'].includes(result?.status ?? '');
  const statusSummary = kind === 'status' && !active && reportDelivered
    ? '研究流程已结束，报告与执行记录已保存。' : undefined;
  return {
    id: group.key,
    kind,
    title: titleForGroup(normalized, kind),
    summary: statusSummary ?? (fulltext ? fulltextSummary(fulltext, fallbackSummary) : (toolCall && !eventMessage(last)
      ? `${toolLabel(tool)}${toolCall.status === 'partial' || toolCall.status === 'partial_success' ? '部分完成' : toolCall.error ? '调用失败' : '调用完成'}。`
      : fallbackSummary)),
    timestamp: timelineEventTime(sortedEvents[0]) || fallbackTimestamp,
    timestampIsSnapshot: false,
    tone: statusSummary ? 'success' : toneForGroup(normalized, toolCall, active),
    durationSeconds: groupDuration(normalized, toolCall),
    agent: agentForGroup(normalized, kind),
    narrative: fulltext ? fulltextNarrative(fulltext) : undefined,
    paragraph,
    hidden: isTechnicalRunStatus(normalized, kind),
    events: sortedEvents,
    toolCall,
  };
}

/**
 * Build a chronological, lossless view over real job events. Related trace lines
 * are folded into one operation, while every original EventItem stays in events.
 */
export function buildRunTimeline(events: EventItem[], toolCalls: ToolCall[] = [], fallbackTimestamp = '', active = false, result?: PipelineResult | null): RunTimelineItem[] {
  const groups = new Map<string, EventGroup>();
  for (const event of events) {
    const key = groupKey(event);
    const group = groups.get(key) ?? { key, events: [] };
    group.events.push(event);
    groups.set(key, group);
  }
  const representedTools = new Set([...groups.keys()].filter(key => key.startsWith('tool:')).map(key => key.slice(5)));
  for (const [index, call] of toolCalls.entries()) {
    if (representedTools.has(call.tool)) continue;
    groups.set(`tool:${call.tool}:snapshot:${index}`, { key: `tool:${call.tool}:snapshot:${index}`, events: [] });
  }
  const items = [...groups.values()].map(group => {
    if (!group.key.includes(':snapshot:')) return makeItem(group, toolCalls, fallbackTimestamp, active, result);
    const index = Number(group.key.split(':snapshot:').at(-1));
    const call = toolCalls[index];
    return {
      id: group.key,
      kind: 'tool' as const,
      title: toolLabel(call.tool),
      summary: `${toolLabel(call.tool)}${call.status === 'partial' || call.status === 'partial_success' ? '部分完成' : call.error ? '调用失败' : '调用完成'}。`,
      timestamp: fallbackTimestamp,
      timestampIsSnapshot: Boolean(fallbackTimestamp),
      tone: toneForGroup({ key: group.key, events: [] }, call),
      durationSeconds: call.duration_seconds,
      agent: 'main' as const,
      events: [],
      toolCall: call,
    };
  });
  return items.sort((left, right) => {
    const leftTime = Date.parse(left.timestamp);
    const rightTime = Date.parse(right.timestamp);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return leftTime - rightTime;
    if (left.events.length && right.events.length) return left.events[0].seq - right.events[0].seq;
    if (left.events.length) return -1;
    if (right.events.length) return 1;
    return 0;
  });
}

export function timelineEventDetails(event: EventItem): Record<string, unknown> {
  return Object.fromEntries(Object.entries(dataOf(event)).filter(([key]) => !['time', 'stage', 'message'].includes(key)));
}

export function timelineEventAction(event: EventItem): string {
  const data = dataOf(event);
  const action = stringValue(data.event);
  const labels: Record<string, string> = { queued: '排队', start: '开始', waiting: '等待', finish: '结束', fallback: '降级' };
  if (action) return labels[action] ?? action;
  if (event.kind === 'trace') return stageLabel(event.stage);
  return kindLabel(event.kind);
}

export { fallbackEventMessage as timelineEventMessage };
