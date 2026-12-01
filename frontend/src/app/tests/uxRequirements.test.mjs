import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import Module from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = relative => fs.readFileSync(path.join(appRoot, relative), 'utf8');

function load(relative) {
  const filename = path.join(appRoot, relative);
  const built = buildSync({
    entryPoints: [filename], bundle: true, platform: 'node', format: 'cjs',
    write: false, logLevel: 'silent',
  });
  const loaded = new Module(filename);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(built.outputFiles[0].text, filename);
  return loaded.exports;
}

test('research brief keeps at most three supported findings without placeholders', () => {
  const { supportedFindings } = load('utils/researchBrief.ts');
  const finding = statement => ({ statement, evidence: [{ paper_id: 'fixture-paper' }] });
  const brief = {
    findings: [finding('one'), { statement: 'unsupported', evidence: [] }, finding('two'), finding('three'), finding('four')],
    key_papers: [], next_step: { action: 'verify' }, limitations: [],
  };
  assert.deepEqual(supportedFindings(brief).map(item => item.statement), ['one', 'two', 'three']);
  assert.deepEqual(supportedFindings({ ...brief, findings: [finding('only one')] }).length, 1);
  assert.deepEqual(supportedFindings({ ...brief, findings: [
    finding('作者报告基线 LLM 降低幻觉（f12）'), finding('基线LLM降低幻觉'), finding('基线LLM未降低幻觉'),
  ] }).map(item => item.statement), ['作者报告基线 LLM 降低幻觉（f12）', '基线LLM未降低幻觉']);
});

test('preferred paper count and the parallel optimization switch remain explicit in the composer', () => {
  const conversation = source('layout/components/conversation/Conversation.tsx');
  const countSelect = source('layout/components/conversation/PaperCountSelect.tsx');
  const settings = source('layout/components/settings/SettingsPanel.tsx');
  const { DEFAULT_PAPER_COUNT, PAPER_COUNT_OPTIONS } = load('../../../shared/contracts.ts');
  assert.equal(DEFAULT_PAPER_COUNT, 3);
  assert.deepEqual([...PAPER_COUNT_OPTIONS], [1, 3, 5, 8]);
  assert.match(countSelect, /PAPER_COUNT_OPTIONS/);
  assert.match(settings, /PAPER_COUNT_OPTIONS/);
  assert.match(countSelect, /aria-label="精选论文数量"/);
  assert.match(conversation, /高级设置/);
  assert.match(conversation, /role="switch" aria-label="并行优化"/);
  assert.match(conversation, /event.target.checked \? 'parallel' : 'sequential'/);
  assert.doesNotMatch(conversation, /aria-label="研究执行方式"/);
  const store = source('stores/workspaceStore.ts');
  assert.match(store, /topK: DEFAULT_PAPER_COUNT/);
  assert.match(store, /topK: state\.config\?\.default_top_k \?\? DEFAULT_PAPER_COUNT/);
  assert.match(store, /executionMode: 'sequential'/);
  const { requestedExecutionMode } = load('utils/researchBrief.ts');
  assert.equal(requestedExecutionMode(undefined), 'sequential');
  assert.equal(requestedExecutionMode('auto'), 'sequential');
  assert.equal(requestedExecutionMode('parallel'), 'parallel');
  assert.equal(requestedExecutionMode('concurrent'), 'parallel');
});

test('paper title citations cover old reports without rewriting URLs, code or machine references', () => {
  const { paperTitleCitations } = load('utils/paperCitations.ts');
  const papers = [
    { paper_id: 'arxiv:2604.17293', title: 'Beyond I Don’t Know' },
    { paper_id: 'openalex:W7148253449', title: 'Truth-Aligned Uncertainty' },
  ];
  const input = '[arxiv:2604.17293] 对比 openalex:W7148253449。\n\n'
    + '- [arxiv:2604.17293] Beyond I Don’t Know\n\n'
    + '[arxiv:2604.17293](https://example.org/arxiv:2604.17293)\n\n'
    + '`arxiv:2604.17293`\n\n[arxiv:2604.172930]';
  const output = paperTitleCitations(input, papers);
  assert.ok(output.includes('《Beyond I Don’t Know》 对比 Truth-Aligned Uncertainty'));
  assert.ok(output.includes('- 《Beyond I Don’t Know》\n'));
  assert.ok(!output.includes('《Beyond I Don’t Know》 Beyond I Don’t Know'));
  assert.ok(output.includes('[Beyond I Don’t Know](https://example.org/arxiv:2604.17293)'));
  assert.ok(output.includes('`arxiv:2604.17293`'));
  assert.ok(output.includes('[arxiv:2604.172930]'));
  assert.equal(papers[0].paper_id, 'arxiv:2604.17293');
  const { readableReportMarkdown } = load('utils/reportMarkdown.ts');
  const dynamic = '# 如何选择拒答机制\n\n## 决策建议\n\n先比较风险控制条件。';
  assert.equal(readableReportMarkdown(dynamic, [{ paper_ids: ['arxiv:2604.17293'], method: 'some metadata' }], papers), dynamic);
});

test('all three delivery states stay separate from execution completion', () => {
  const { deliveryStatusFor, deliveryStatusLabels } = load('utils/researchBrief.ts');
  assert.deepEqual(Object.keys(deliveryStatusLabels).sort(), ['no_result', 'preliminary_notes', 'result']);
  assert.equal(deliveryStatusFor({ delivery_status: 'no_result', status: 'completed' }), 'no_result');
  assert.equal(deliveryStatusFor({ status: 'completed' }, { delivery_status: 'preliminary_notes' }), 'preliminary_notes');
  assert.equal(deliveryStatusFor({ status: 'completed' }), null);
});

test('execution log is folded by default and merges identical errors with details retained', () => {
  const { groupExecutionErrors } = load('utils/executionLog.ts');
  const duplicate = { code: 'invalid_model_output', stage: 'summary', message: 'fixture invalid output' };
  const groups = groupExecutionErrors([duplicate, { ...duplicate }, { ...duplicate, message: 'different' }]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[0].items.length, 2);
  const activity = source('layout/components/activity/ActivityPanel.tsx');
  assert.match(activity, /<details className="execution-log">/);
  assert.doesNotMatch(activity, /<details className="execution-log" open/);
  assert.match(activity, /相同错误 ×/);
});

test('run timeline is chronological, lossless and folds tool and paper operations', () => {
  const { buildRunTimeline, timelineEventTime } = load('utils/runTimeline.ts');
  const events = [
    { seq: 1, timestamp: '2026-11-29T00:00:00Z', kind: 'status', message: '研究已提交。', data: {} },
    { seq: 2, timestamp: '2026-11-29T00:00:01Z', kind: 'progress', message: '调用 MCP 工具：run_research_pipeline', data: {} },
    { seq: 3, timestamp: '2026-11-29T00:00:02.500Z', kind: 'trace', stage: 'fulltext_paper', message: '正在下载论文', data: { time: '2026-11-29T00:00:02Z', event: 'start', step: 'download', paper_id: 'p1' } },
    { seq: 4, timestamp: '2026-11-29T00:00:05.500Z', kind: 'trace', stage: 'fulltext_paper', message: 'PDF 已取得。', data: { time: '2026-11-29T00:00:05Z', event: 'finish', step: 'download', paper_id: 'p1', status: 'downloaded' } },
    { seq: 5, timestamp: '2026-11-29T00:00:06.500Z', kind: 'trace', stage: 'main_agent_tool_call', data: { time: '2026-11-29T00:00:06Z', tool: 'run_research_pipeline', status: 'completed', duration_seconds: 5 } },
  ];
  const call = { tool: 'run_research_pipeline', status: 'completed', duration_seconds: 5, arguments: { query: 'agent' } };
  const items = buildRunTimeline(events, [call]);
  assert.equal(items.flatMap(item => item.events).length, events.length);
  assert.equal(timelineEventTime(events[2]), '2026-11-29T00:00:02Z');
  const download = items.find(item => item.kind === 'fulltext');
  assert.equal(download.events.length, 2);
  assert.equal(download.timestamp, '2026-11-29T00:00:02Z');
  assert.equal(download.tone, 'success');
  assert.equal(download.durationSeconds, 3);
  const tool = items.find(item => item.kind === 'tool');
  assert.equal(tool.events.length, 2);
  assert.equal(tool.toolCall, call);
  const activeTool = buildRunTimeline(events.slice(0, 2), [], '', true).find(item => item.kind === 'tool');
  assert.equal(activeTool.tone, 'running');
  const historicalStatus = { seq: 6, timestamp: '2026-11-29T00:00:07Z', kind: 'status', message: '正在准备。', data: { status: 'running' } };
  assert.equal(buildRunTimeline([historicalStatus])[0].tone, 'info');
  assert.equal(buildRunTimeline([historicalStatus], [], '', true)[0].tone, 'info');
  const fulltextSummary = { seq: 7, timestamp: '2026-11-29T00:00:08Z', kind: 'trace', stage: 'fulltexts', data: { status: 'fulltexts_ready' } };
  assert.equal(buildRunTimeline([fulltextSummary])[0].title, '下载与转换论文');
  const snapshot = buildRunTimeline([], [call], '2026-11-29T00:00:10Z')[0];
  assert.equal(snapshot.timestampIsSnapshot, true);
  assert.equal(snapshot.events.length, 0);
  const conversation = source('layout/components/conversation/Conversation.tsx');
  assert.match(conversation, /<RunTimeline/);
  assert.doesNotMatch(conversation, /\.slice\(-4\)/);
  const timeline = source('layout/components/activity/RunTimeline.tsx');
  assert.match(timeline, /run-timeline-overview/);
  assert.match(timeline, /run-timeline-shell/);
  assert.doesNotMatch(timeline, /全部展开|formatTime|formatDuration|个步骤|条记录/);
  assert.match(timeline, /redactSensitiveData/);
  const theme = source('theme/theme.css');
  assert.match(theme, /\.conversation-header \{ height: 62px; flex: 0 0 62px;/);
  assert.match(theme, /\.dock-header \{ height: 62px; flex: 0 0 62px;/);
  assert.match(theme, /\.conversation-header \{ height: 54px; flex-basis: 54px;/);
  assert.match(theme, /\.dock-header \{ height: 54px; flex-basis: 54px;/);
});

test('runtime updates status in place and adds a narrative only after a fulltext batch finishes', () => {
  const { buildRunTimeline } = load('utils/runTimeline.ts');
  const statuses = ['研究已提交。', '研究任务已加入队列。', '正在准备研究环境。'].map((message, index) => ({
    seq: index + 1, timestamp: `2026-11-29T00:00:0${index}Z`, kind: 'status', message, data: {},
  }));
  const statusItems = buildRunTimeline(statuses, [], '', true);
  assert.equal(statusItems.length, 1);
  assert.equal(statusItems[0].id, 'status:runtime');
  assert.equal(statusItems[0].summary, '正在准备研究环境。');
  assert.equal(statusItems[0].events.length, 3);

  const fulltextEvents = ['paper_1', 'paper_2'].flatMap((paperId, index) => [
    { seq: 4 + index * 2, timestamp: `2026-11-29T00:00:0${4 + index * 2}Z`, kind: 'trace', stage: 'fulltext_paper',
      data: { event: 'start', step: 'download', paper_id: paperId, title: `Paper ${index + 1}` } },
    { seq: 5 + index * 2, timestamp: `2026-11-29T00:00:0${5 + index * 2}Z`, kind: 'trace', stage: 'fulltext_paper',
      data: { event: 'finish', step: 'fulltext', paper_id: paperId, complete: index === 0,
        status: index === 0 ? 'converted' : 'partial', error_codes: index === 0 ? [] : ['conversion_failed'] } },
  ]);
  const running = buildRunTimeline(fulltextEvents, [], '', true);
  assert.equal(running.length, 1);
  assert.equal(running[0].title, '下载与转换论文');
  assert.match(running[0].summary, /已处理 2\/2 篇/);
  assert.equal(running[0].narrative, undefined);
  const finished = buildRunTimeline([...fulltextEvents, {
    seq: 8, timestamp: '2026-11-29T00:00:08Z', kind: 'trace', stage: 'fulltexts',
    data: { status: 'fulltexts_ready', success_count: 1 },
  }])[0];
  assert.equal(finished.events.length, 5);
  assert.equal(finished.tone, 'partial');
  assert.match(finished.narrative, /本批完成 2 篇论文的材料处理：1 篇形成完整全文/);
  const timeline = source('layout/components/activity/RunTimeline.tsx');
  assert.match(timeline, /run-batch-narrative/);
  assert.doesNotMatch(timeline, /run-agent-presence/);
  const theme = source('theme/theme.css');
  assert.doesNotMatch(theme, /\.run-timeline-list::before/);
  assert.match(theme, /\.run-timeline-copy \{[^}]*display: flex; align-items: center;/);
  assert.doesNotMatch(theme, /\.run-batch-narrative\.tone-/);
  assert.doesNotMatch(theme, /\.run-batch-narrative \{[^}]*border-left/);
});

test('technical run statuses stay hidden while delivered reports lead the terminal messaging', () => {
  const { buildRunTimeline } = load('utils/runTimeline.ts');
  const events = [
    { seq: 1, timestamp: '2026-11-29T00:00:00Z', kind: 'progress', message: '状态=partial，run_id=technical-run-id', data: {} },
    { seq: 2, timestamp: '2026-11-29T00:00:01Z', kind: 'execution_record',
      message: '当前交付为初步研究笔记，证据或覆盖仍有缺口，请结合限制说明阅读。', data: { status: 'partial_success' } },
  ];
  const items = buildRunTimeline(events);
  assert.equal(items[0].hidden, true);
  assert.equal(items[0].paragraph, undefined);
  assert.deepEqual(items.filter(item => !item.hidden).map(item => item.paragraph), [
    '当前交付为初步研究笔记，证据或覆盖仍有缺口，请结合限制说明阅读。',
  ]);
  assert.equal(items.flatMap(item => item.events).length, 2);
  assert.ok(!items.some(item => item.paragraph?.includes('run_id')));

  const delivered = buildRunTimeline([...events, {
    seq: 3, timestamp: '2026-11-29T00:00:02Z', kind: 'status', message: '当前交付为初步研究笔记。',
    data: { status: 'partial_success', delivery_status: 'preliminary_notes' },
  }], [], '', false, {
    status: 'partial_success', delivery_status: 'preliminary_notes',
    report: { overview: '综合判断', markdown: '# 可阅读的研究报告' },
  });
  assert.equal(delivered.find(item => item.kind === 'event' && !item.hidden).paragraph,
    '研究报告已生成，可在下方阅读；内容基于当前可用材料，论文覆盖与证据限制见研究简报。');
  assert.equal(delivered.find(item => item.kind === 'status').summary, '研究流程已结束，报告与执行记录已保存。');
  assert.equal(delivered.find(item => item.kind === 'status').tone, 'success');

  const failed = buildRunTimeline([...events, {
    seq: 3, timestamp: '2026-11-29T00:00:02Z', kind: 'status', message: '当前交付为初步研究笔记。',
    data: { status: 'partial_success', delivery_status: 'preliminary_notes' },
  }], [], '', false, {
    status: 'partial_success', delivery_status: 'preliminary_notes',
    report: { overview: '', markdown: '# 论文综合研究报告\n\n## 生成失败\n\n未生成可读的综合正文。' },
  });
  assert.equal(failed.find(item => item.kind === 'event' && !item.hidden).paragraph,
    '当前交付为初步研究笔记，证据或覆盖仍有缺口，请结合限制说明阅读。');
  assert.notEqual(failed.find(item => item.kind === 'status').summary, '研究流程已结束，报告与执行记录已保存。');
  const timeline = source('layout/components/activity/RunTimeline.tsx');
  assert.match(timeline, /item\.paragraph/);
  assert.match(timeline, /run-timeline-paragraph-slot/);
  assert.match(timeline, /\.filter\(item => !item\.hidden\)/);
  const theme = source('theme/theme.css');
  assert.match(theme, /\.run-batch-narrative, \.run-timeline-paragraph/);
});

test('repeated fulltext waiting updates replace the same visible row without losing raw events', () => {
  const { buildRunTimeline, timelineEventRows } = load('utils/runTimeline.ts');
  const events = [
    { seq: 1, timestamp: '2026-11-29T00:00:01Z', kind: 'trace', stage: 'fulltext_paper', message: 'Paper 1 waited 75 seconds',
      data: { event: 'waiting', step: 'download', paper_id: 'p1', elapsed_seconds: 75 } },
    { seq: 2, timestamp: '2026-11-29T00:00:02Z', kind: 'trace', stage: 'fulltext_paper', message: 'Paper 2 waited 15 seconds',
      data: { event: 'waiting', step: 'download', paper_id: 'p2', elapsed_seconds: 15 } },
    { seq: 3, timestamp: '2026-11-29T00:00:03Z', kind: 'trace', stage: 'fulltext_paper', message: 'Paper 1 waited 90 seconds',
      data: { event: 'waiting', step: 'download', paper_id: 'p1', elapsed_seconds: 90 } },
    { seq: 4, timestamp: '2026-11-29T00:00:04Z', kind: 'trace', stage: 'fulltext_paper', message: 'Paper 2 waited 30 seconds',
      data: { event: 'waiting', step: 'download', paper_id: 'p2', elapsed_seconds: 30 } },
    { seq: 5, timestamp: '2026-11-29T00:00:05Z', kind: 'trace', stage: 'fulltext_paper', message: 'Paper 1 downloaded',
      data: { event: 'finish', step: 'download', paper_id: 'p1', status: 'downloaded' } },
  ];
  const initialRows = timelineEventRows(events.slice(0, 2));
  const rows = timelineEventRows(events);
  assert.deepEqual(rows.map(row => row.event.seq), [3, 4, 5]);
  assert.equal(rows[0].key, initialRows[0].key);
  assert.equal(rows[1].key, initialRows[1].key);
  assert.deepEqual(rows.slice(0, 2).map(row => row.event.data.elapsed_seconds), [90, 30]);
  assert.equal(buildRunTimeline(events)[0].events.length, events.length);

  const retried = timelineEventRows([...events, { seq: 6, timestamp: '2026-11-29T00:00:06Z', kind: 'trace', stage: 'fulltext_paper',
    data: { event: 'waiting', step: 'download', paper_id: 'p1', elapsed_seconds: 5 } }]);
  assert.deepEqual(retried.map(row => row.event.seq), [3, 4, 5, 6]);
  const timeline = source('layout/components/activity/RunTimeline.tsx');
  assert.match(timeline, /timelineEventRows\(item\.events\)/);
});

test('run timeline attributes work to real Agent roles without labeling tools as agents', () => {
  const { buildRunTimeline, runAgentInfo } = load('utils/runTimeline.ts');
  const events = [
    { seq: 1, timestamp: '2026-11-29T00:00:00Z', kind: 'progress', message: '调用 MCP 工具：search_papers', data: {} },
    { seq: 2, timestamp: '2026-11-29T00:00:01Z', kind: 'trace', stage: 'selector', data: { event: 'start', agent: 'llm_selector' } },
    { seq: 3, timestamp: '2026-11-29T00:00:02Z', kind: 'trace', stage: 'research_summarize', data: { event: 'start', agent: 'llm_research_analyst', paper_id: 'p1' } },
    { seq: 4, timestamp: '2026-11-29T00:00:03Z', kind: 'trace', stage: 'research_report', data: { event: 'start', agent: 'llm_research_analyst' } },
    { seq: 5, timestamp: '2026-11-29T00:00:04Z', kind: 'trace', stage: 'fulltext_paper', data: { event: 'start', paper_id: 'p1' } },
  ];
  const items = buildRunTimeline(events);
  assert.equal(items.find(item => item.kind === 'tool').agent, 'main');
  assert.equal(items.find(item => item.kind === 'selection').agent, 'selector');
  assert.equal(items.find(item => item.kind === 'analysis').agent, 'research');
  assert.equal(items.find(item => item.kind === 'report').agent, 'research');
  assert.equal(items.find(item => item.kind === 'fulltext').agent, undefined);
  assert.deepEqual(Object.values(runAgentInfo).map(item => item.name), ['MainAgent', 'Selector', 'Research Analyst']);
  const timeline = source('layout/components/activity/RunTimeline.tsx');
  assert.match(timeline, /<AgentRoleFlow agents=\{flowAgents\}\/>/);
  assert.match(timeline, /\.filter\(agent => items\.some\(item => item\.agent === agent\)\)/);
  assert.doesNotMatch(timeline, /run-agent-flow-arrow/);
  assert.match(timeline, /data-agent=\{item\.agent\}/);
  assert.match(timeline, /item\.agent && <AgentBadge/);
  const theme = source('theme/theme.css');
  assert.match(theme, /\.run-agent-badge\.agent-main/);
  assert.match(theme, /\.run-agent-badge\.agent-selector/);
  assert.match(theme, /\.run-agent-badge\.agent-research/);
});

test('paper reader exposes three peer views and keeps PDF navigation controls', () => {
  const reader = source('layout/components/paper-reader/PaperReader.tsx');
  assert.match(reader, /研究笔记/);
  assert.match(reader, /PDF 原文/);
  assert.match(reader, /原文 Markdown/);
  const viewer = source('layout/components/paper-reader/PdfViewer.tsx');
  for (const label of ['上一页', '下一页', 'PDF 页码', '放大 PDF', '缩小 PDF', '搜索 PDF 原文', '扩大 PDF 阅读']) {
    assert.ok(viewer.includes(label), label);
  }
  assert.match(viewer, /readPdfArtifact/);
  assert.doesNotMatch(viewer, /readArtifact\(/);
  assert.match(viewer, /当前桌面运行时没有 readPdfArtifact 接口/);
});

test('PDF page, zoom, search and evidence location use bounded physical-page parameters', () => {
  const { canLocatePdfEvidence, normalizePdfPage, normalizePdfZoom, pdfViewerUrl } = load('utils/pdf.ts');
  assert.equal(normalizePdfPage(-4), 1);
  assert.equal(normalizePdfPage('3'), 3);
  assert.equal(normalizePdfZoom(999), 200);
  const url = pdfViewerUrl('blob:fixture', 4, 125, 'evidence term');
  assert.match(url, /page=4/);
  assert.match(url, /zoom=125/);
  assert.match(url, /search=evidence\+term/);
  assert.equal(canLocatePdfEvidence({ paper_id: 'p', pdf_artifact_id: 'a', page_number: 2 }), true);
  assert.equal(canLocatePdfEvidence({ paper_id: 'p', pdf_artifact_id: 'a', page_number: 0 }), false);
  assert.equal(canLocatePdfEvidence({ paper_id: 'p', page_number: 2 }), false);
});

test('canonical report artifact is the single report reading target', () => {
  const { reportArtifactFor } = load('utils/researchBrief.ts');
  const artifacts = [
    { artifact_id: 'other', kind: 'report', name: 'other.md' },
    { artifact_id: 'canonical', kind: 'report', name: 'canonical.md' },
  ];
  assert.equal(reportArtifactFor({ brief: { report_artifact_id: 'canonical' }, report: { report_artifact_id: 'other' } }, artifacts).artifact_id, 'canonical');
  const conversation = source('layout/components/conversation/Conversation.tsx');
  assert.match(conversation, /brief-report-link|ResearchBriefView/);
  assert.doesNotMatch(conversation, /<MarkdownContent text=\{result\.report/);
});

test('recovery covers pending and partial success without submit or cancel on cleanup', () => {
  const { isJobActive, isJobFinished } = load('utils/status.ts');
  assert.equal(isJobActive('pending'), true);
  assert.equal(isJobFinished('partial_success'), true);
  const recovery = source('hooks/useJobRecovery.ts');
  assert.match(recovery, /import\.meta\.hot\.dispose/);
  assert.match(recovery, /subscribeJob/);
  assert.match(recovery, /refreshJob/);
  assert.doesNotMatch(recovery, /sendMessage|cancelJob|cancelActiveJob/);
});

test('task metrics keep semantic ranks, Agent scores and wall time distinct', () => {
  const { taskRankings, taskTotalSeconds } = load('utils/taskMetrics.ts');
  const papers = [
    { paper_id: 'a', initial_score: 0.99, ranking_details: { cosine_similarity: 0.2 } },
    { paper_id: 'b', initial_score: 0.1, ranking_details: { cosine_similarity: 0.8 } },
    { paper_id: 'missing', initial_score: 1, ranking_details: {} },
    { paper_id: 'zero', ranking_details: { cosine_similarity: 0 } },
  ];
  const result = { papers, top_k: 2, selected_papers: [
    { paper_id: 'a', rank: 2, final_score: 0 },
    { paper_id: 'b', rank: 1, final_score: 0.9 },
  ], metrics: { main_agent_wall_seconds: 12 }, timings: [
    { stage: 'search', duration_seconds: 4 },
    { stage: 'total', duration_seconds: 10 },
  ] };
  const metrics = taskRankings(result);
  assert.deepEqual(metrics.semantic.map(paper => paper.paper_id), ['b', 'a']);
  assert.deepEqual(metrics.selected.map(paper => paper.paper_id), ['b', 'a']);
  assert.equal(metrics.semanticMean, 0.5);
  assert.equal(metrics.selectedMean, 0.45);
  assert.equal(taskTotalSeconds(result), 12);
  assert.equal(taskTotalSeconds({ ...result, metrics: {} }), 10);
  assert.equal(taskTotalSeconds({ ...result, metrics: {}, timings: [] }), null);
  assert.deepEqual(papers.map(paper => paper.paper_id), ['a', 'b', 'missing', 'zero']);
  assert.equal(taskRankings({ ...result, papers: [papers[2]] }).semanticMean, null);
});
