import { useMemo, useState } from 'react';
import { Activity, BookOpen, ChevronDown, CircleAlert, Clock3, Download, FileText, ListFilter, LoaderCircle, ScanSearch, Search, Wrench } from 'lucide-react';
import type { EventItem, Job } from '../../../types/contracts';
import { buildRunTimeline, runAgentInfo, timelineEventAction, timelineEventDetails, timelineEventMessage, timelineEventRows, type RunAgent, type RunTimelineItem, type RunTimelineTone } from '../../../utils/runTimeline';
import { redactSensitiveData } from '../../../utils/redactSensitive';

const toneLabels: Record<RunTimelineTone, string> = {
  info: '', pending: '等待', running: '进行中', success: '', partial: '部分完成', error: '失败',
};

function TimelineIcon({ item }: { item: RunTimelineItem }) {
  if (item.tone === 'running') return <LoaderCircle size={14} className="spin"/>;
  if (item.tone === 'error') return <CircleAlert size={14}/>;
  if (item.kind === 'tool') return <Wrench size={14}/>;
  if (item.kind === 'fulltext') return <Download size={14}/>;
  if (item.kind === 'analysis') return <BookOpen size={14}/>;
  if (item.kind === 'report') return <FileText size={14}/>;
  if (item.kind === 'selection') return <ListFilter size={14}/>;
  if (item.kind === 'ranking') return <ScanSearch size={14}/>;
  if (item.kind === 'search') return <Search size={14}/>;
  return <Clock3 size={14}/>;
}

function AgentBadge({ agent, withDuty = false }: { agent: RunAgent; withDuty?: boolean }) {
  const info = runAgentInfo[agent];
  return <span className={`run-agent-badge agent-${agent}`} title={`${info.name} · ${info.responsibility}`}>
    <span>{info.name}</span>
    {withDuty && <small>{info.responsibility}</small>}
  </span>;
}

type FlowAgent = Exclude<RunAgent, 'main'>;

function AgentRoleFlow({ agents }: { agents: FlowAgent[] }) {
  if (!agents.length) return null;
  const label = agents.map(agent => {
    const info = runAgentInfo[agent];
    return `${info.name} ${info.responsibility}`;
  }).join('，');
  return <span className="run-agent-flow" aria-label={`已触发 Agent：${label}`}>
    {agents.map(agent => <AgentBadge agent={agent} withDuty key={agent}/>)}
  </span>;
}

function SafeJson({ value }: { value: unknown }) {
  return <pre>{JSON.stringify(redactSensitiveData(value), null, 2)}</pre>;
}

function TimelineEvent({ event }: { event: EventItem }) {
  const details = timelineEventDetails(event);
  return <li className={`run-timeline-event ${event.kind === 'error' ? 'is-error' : ''}`}>
    <div className="run-timeline-event-copy">
      <p><span className="run-timeline-event-action">{timelineEventAction(event)}</span>{timelineEventMessage(event)}</p>
      {Object.keys(details).length > 0 && <details className="run-timeline-raw"><summary>查看事件数据</summary><SafeJson value={details}/></details>}
    </div>
  </li>;
}

export function RunTimeline({ job, active = false }: { job: Job; active?: boolean }) {
  const events = job.events ?? [];
  const toolCalls = job.result?.tool_calls ?? [];
  const items = useMemo(() => buildRunTimeline(events, toolCalls, job.updated_at, active, job.result)
    .filter(item => !item.hidden), [events, toolCalls, job.updated_at, active, job.result]);
  const flowAgents = useMemo<FlowAgent[]>(() => (['selector', 'research'] as const)
    .filter(agent => items.some(item => item.agent === agent)), [items]);
  const [traceOpen, setTraceOpen] = useState(true);
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});

  return <section className={`run-timeline-shell ${active ? 'is-active' : 'is-history'}`} aria-label="执行时间线">
    <details className="run-timeline" open={traceOpen} onToggle={event => setTraceOpen(event.currentTarget.open)}>
      <summary className="run-timeline-overview">
        {active ? <LoaderCircle size={15} className="spin"/> : <Activity size={15}/>}
        <span className="run-timeline-overview-copy">
          <strong>{active ? '正在执行研究流程' : '执行了研究流程'}</strong>
          <AgentRoleFlow agents={flowAgents}/>
        </span>
        <ChevronDown size={13} className="run-timeline-overview-chevron"/>
      </summary>
      {items.length ? <ol className="run-timeline-list" role={active ? 'log' : undefined} aria-live={active ? 'polite' : 'off'} aria-relevant="additions text">
        {items.map(item => {
          if (item.paragraph) return <li className="run-timeline-paragraph-slot" key={item.id}>
            <p className="run-timeline-paragraph">{item.paragraph}</p>
          </li>;
          const isOpen = openOverrides[item.id] ?? false;
          return <li className={`run-timeline-slot tone-${item.tone}`} key={item.id} data-agent={item.agent}>
            <details className="run-timeline-item" open={isOpen} onToggle={event => {
              const open = event.currentTarget.open;
              if (open !== isOpen) setOpenOverrides(previous => ({ ...previous, [item.id]: open }));
            }}>
              <summary>
                <span className="run-timeline-marker"><TimelineIcon item={item}/></span>
                <span className="run-timeline-copy">
                  {item.agent && <AgentBadge agent={item.agent}/>}
                  <strong>{item.title}</strong>
                  {toneLabels[item.tone] && <span className={`run-timeline-status tone-${item.tone}`}>{toneLabels[item.tone]}</span>}
                  <span className="run-timeline-summary">{item.summary}</span>
                </span>
                <ChevronDown className="run-timeline-chevron" size={12}/>
              </summary>
              <div className="run-timeline-detail">
                {item.toolCall && <div className="run-tool-call-summary">
                  <span>{item.toolCall.controller === 'scripted_demo' ? '演示脚本控制' : '模型工具调用'}</span>
                  <code>{item.toolCall.tool}</code>
                </div>}
                {item.toolCall?.error && <p className="run-tool-call-error">{item.toolCall.error}</p>}
                {item.toolCall?.arguments && Object.keys(item.toolCall.arguments).length > 0 && <details className="run-timeline-raw tool-arguments">
                  <summary>查看工具参数</summary><SafeJson value={item.toolCall.arguments}/>
                </details>}
                {item.events.length > 0 && <ol className="run-timeline-events" aria-label={`${item.title}的 ${item.events.length} 条原始事件`}>
                  {timelineEventRows(item.events).map(({ key, event }) => <TimelineEvent event={event} key={`${item.id}:${key}`}/>) }
                </ol>}
              </div>
            </details>
            {item.narrative && <p className="run-batch-narrative">{item.narrative}</p>}
          </li>;
        })}
      </ol> : <p className="run-timeline-empty">正在等待服务端记录任务事件…</p>}
    </details>
  </section>;
}
