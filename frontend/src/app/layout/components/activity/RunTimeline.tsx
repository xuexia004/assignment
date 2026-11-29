import { useMemo, useState } from 'react';
import { Activity, BookOpen, ChevronDown, CircleAlert, Clock3, Download, FileText, ListFilter, LoaderCircle, ScanSearch, Search, Wrench } from 'lucide-react';
import type { EventItem, Job } from '../../../types/contracts';
import { buildRunTimeline, timelineEventAction, timelineEventDetails, timelineEventMessage, type RunTimelineItem, type RunTimelineTone } from '../../../utils/runTimeline';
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
  const items = useMemo(() => buildRunTimeline(events, toolCalls, job.updated_at, active), [events, toolCalls, job.updated_at, active]);
  const [traceOpen, setTraceOpen] = useState(true);
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>({});
  const currentId = active ? ([...items].reverse().find(item => item.tone === 'running' || item.tone === 'pending') ?? items.at(-1))?.id : '';

  return <section className={`run-timeline-shell ${active ? 'is-active' : 'is-history'}`} aria-label="执行时间线">
    <details className="run-timeline" open={traceOpen} onToggle={event => setTraceOpen(event.currentTarget.open)}>
      <summary className="run-timeline-overview">
        {active ? <LoaderCircle size={15} className="spin"/> : <Activity size={15}/>}
        <span className="run-timeline-overview-copy">
          <strong>{active ? '正在执行研究流程' : '执行了研究流程'}</strong>
        </span>
        <ChevronDown size={13} className="run-timeline-overview-chevron"/>
      </summary>
      {items.length ? <ol className="run-timeline-list" role={active ? 'log' : undefined} aria-live={active ? 'polite' : 'off'} aria-relevant="additions text">
        {items.map(item => {
          const isOpen = openOverrides[item.id] ?? (active && item.id === currentId);
          return <li className={`run-timeline-slot tone-${item.tone}`} key={item.id}>
            <details className="run-timeline-item" open={isOpen} onToggle={event => {
              const open = event.currentTarget.open;
              if (open !== isOpen) setOpenOverrides(previous => ({ ...previous, [item.id]: open }));
            }}>
              <summary>
                <span className="run-timeline-marker"><TimelineIcon item={item}/></span>
                <span className="run-timeline-copy">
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
                  {item.events.map(event => <TimelineEvent event={event} key={`${item.id}:${event.seq}`}/>) }
                </ol>}
              </div>
            </details>
          </li>;
        })}
      </ol> : <p className="run-timeline-empty">正在等待服务端记录任务事件…</p>}
    </details>
  </section>;
}
