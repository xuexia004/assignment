"""Persistent business orchestration used by all six MCP v2 tools.

Source, document and model dependencies are injectable; the default live path
always uses the shared module contracts. Offline fixtures are explicitly labeled.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
from collections.abc import Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from paper_agent.agents.research_agent import build_research_brief, generate_report, summarize_paper
from paper_agent.agents.selector_agent import select_top_k
from paper_agent.config import SELECTOR_CANDIDATE_LIMIT, Settings
from paper_agent.llm_client import ChatClient
from paper_agent.models import ErrorInfo, Paper, PaperSummary, PipelineResult, StageTiming
from paper_agent.services.author_keywords import enrich_cached_author_keywords
from paper_agent.services.cross_encoder_reranker import cross_encoder_rerank
from paper_agent.services.downloader import download_pdf
from paper_agent.services.pdf_converter import convert_pdf
from paper_agent.services.retrieval import (
    build_source_queries,
    match_explicit_targets,
    merge_dedupe_rank,
    normalize_explicit_targets,
    plan_queries,
    target_in_text,
)
from paper_agent.services.semantic_reranker import (
    _paper_text,
    cached_paper_vectors,
    semantic_rerank,
)
from paper_agent.services.value_reranker import value_rerank
from paper_agent.sources.arxiv_source import search_arxiv
from paper_agent.sources.crossref_source import search_crossref
from paper_agent.sources.openalex_source import search_openalex
from paper_agent.storage import PipelineStore

PROGRESS_INTERVAL_SECONDS = 15


def _failure(exc: Exception, stage: str, paper_id: str | None = None) -> ErrorInfo:
    for name in ("error_info", "error"):
        error = getattr(exc, name, None)
        if isinstance(error, ErrorInfo):
            return error.model_copy(deep=True)
    # Third-party exception text can contain credentials or untrusted content.
    return ErrorInfo(code=f"{stage}_failed", message=f"阶段 {stage} 执行失败", stage=stage,
                     paper_id=paper_id, details={"exception_type": type(exc).__name__})


def _usage(llm: Any) -> dict[str, int]:
    usage = getattr(llm, "usage", None)
    return usage.to_dict() if usage and hasattr(usage, "to_dict") else {}


def _delta(before: dict[str, int], after: dict[str, int]) -> dict[str, int]:
    return {key: max(0, value - before.get(key, 0)) for key, value in after.items()}


def _add_errors(run: PipelineResult, errors) -> None:
    """Keep one machine-readable record per failure across resumed stages."""
    seen = {(error.code, error.stage, error.paper_id, error.message) for error in run.errors}
    for error in errors:
        key = (error.code, error.stage, error.paper_id, error.message)
        if key not in seen:
            run.errors.append(error)
            seen.add(key)


class _AnalysisClient:
    """Bound actual JSON requests across papers and their internal sections."""

    def __init__(self, model, gate):
        self.model, self.gate = model, gate

    async def json(self, system, user):
        async with self.gate:
            return await self.model.json(system, user)


class ResearchPipeline:
    """One server-owned LLM shares task-Agent concurrency and request budgets.

    ``papers`` on ``run_research_pipeline`` is an explicit frozen metadata input,
    useful for paired experiments. Injected functions retain the public module
    signatures; injected fixtures do not constitute live API validation.
    """

    def __init__(self, settings: Settings, *, llm=None, search_arxiv_fn=None,
                 search_openalex_fn=None, search_crossref_fn=None, query_planner_fn=None, selector_fn=None,
                 download_fn=None, convert_fn=None, summarize_fn=None, report_fn=None,
                 store=None):
        settings.validate()
        if settings.mode == "live" and getattr(llm, "synthetic", False):
            raise ValueError("合成测试模型仅允许在 demo 模式使用。")
        self.settings = settings
        self.store = store or PipelineStore(settings.output_dir)
        self.llm = llm
        self._injected_llm = llm is not None
        self.searchers = {"arxiv": search_arxiv_fn or search_arxiv,
                          "openalex": search_openalex_fn or search_openalex}
        if settings.crossref_enabled and (settings.mode == "live" or search_crossref_fn is not None):
            self.searchers["crossref"] = search_crossref_fn or search_crossref
        self.query_planner = query_planner_fn or plan_queries
        self.selector = selector_fn or select_top_k
        self.download = download_fn or download_pdf
        self.convert = convert_fn or convert_pdf
        self.summarize = summarize_fn or summarize_paper
        self.report = report_fn or generate_report
        self._injected_selection = selector_fn is not None
        self._locks: dict[str, asyncio.Lock] = {}
        # Serialize separate tool operations while allowing bounded concurrency
        # inside a stage. Shared LLM usage deltas then belong to exactly one run.
        self._operation_gate = asyncio.Lock()
        self._source_gate = asyncio.Semaphore(settings.search_concurrency)
        self._download_gate = asyncio.Semaphore(settings.download_concurrency)
        self._convert_gate = asyncio.Semaphore(settings.conversion_concurrency)
        self._llm_gate = asyncio.Semaphore(settings.llm_concurrency)
        self._analysis_gate = asyncio.Semaphore(settings.llm_concurrency)
        if settings.mode == "demo":
            from paper_agent.demo_fixtures import DemoLLM, demo_papers, prepare_demo_paper

            self.llm = llm or DemoLLM()
            for source, injected in (("arxiv", search_arxiv_fn), ("openalex", search_openalex_fn)):
                if injected is None:
                    async def source_fixture(query, limit, *, settings=None, client=None, _source=source):
                        return demo_papers(_source, limit)
                    self.searchers[source] = source_fixture
            if download_fn is None:
                self.download = prepare_demo_paper
            if convert_fn is None:
                async def already_converted(paper, *, settings=None):
                    return paper
                self.convert = already_converted

    def _model(self):
        if self.llm is None:
            self.llm = ChatClient(self.settings)
        return self.llm

    @asynccontextmanager
    async def _activity(self, run_id: str, stage: str, message: str, **details):
        """Report real running/waiting time without inventing model progress."""
        started = time.perf_counter()
        self.store.event(run_id, stage, event="start", message=message, **details)

        async def waiting():
            while True:
                await asyncio.sleep(PROGRESS_INTERVAL_SECONDS)
                elapsed = round(time.perf_counter() - started, 1)
                self.store.event(run_id, stage, event="waiting", elapsed_seconds=elapsed,
                                 message=f"{message}，已等待 {elapsed:g} 秒。", **details)

        ticker = asyncio.create_task(waiting())
        try:
            yield
        except asyncio.CancelledError:
            with suppress(OSError):
                self.store.event(run_id, stage, event="cancelled",
                                 message=f"操作已取消：{message}", **details)
            raise
        finally:
            ticker.cancel()
            with suppress(asyncio.CancelledError, OSError):
                await ticker

    @asynccontextmanager
    async def _lock(self, run_id: str):
        # directory() validates the ID before any lookup or path access.
        self.store.directory(run_id)
        async with self._operation_gate:
            async with self._locks.setdefault(run_id, asyncio.Lock()):
                yield

    def _settings_for(self, run: PipelineResult) -> Settings:
        directory = self.store.directory(run.run_id)
        # Conversion output must also be independent: baseline/layout share paper IDs.
        return replace(self.settings, markdown_dir=directory / "markdown", summaries_dir=directory / "summaries",
                       reports_dir=directory / "reports")

    def _load(self, run_id: str) -> PipelineResult:
        run = self.store.load(run_id)
        if run.mode != self.settings.mode or run.execution_mode != self.settings.execution_mode:
            raise ValueError("继续运行需要保持原始模式和执行方式。")
        snapshot = run.metrics.get("experiment")
        if isinstance(snapshot, dict) and snapshot.get("config_sha256") != self.settings.experiment_snapshot(top_k=run.top_k)["config_sha256"]:
            raise ValueError("继续运行需要保持原始对照配置与预算。")
        return run

    @staticmethod
    def _validate(idea: str, k: int, query: str) -> None:
        if not isinstance(idea, str) or not 3 <= len(idea.strip()) <= 12000:
            raise ValueError("研究问题需要包含 3 至 12000 个字符。")
        if isinstance(k, bool) or not isinstance(k, int) or not 1 <= k <= 100:
            raise ValueError("Top-k 必须在 1 至 100 之间。")
        if not isinstance(query, str) or len(query) > 1000:
            raise ValueError("检索词不能超过 1000 个字符。")

    def _new(self, idea: str, k: int, query: str) -> PipelineResult:
        self._validate(idea, k, query)
        run = PipelineResult(idea=idea.strip(), query=query.strip(), top_k=k,
                             mode=self.settings.mode, execution_mode=self.settings.execution_mode)
        run.output_dir = str(self.store.directory(run.run_id))
        run.metrics = {"completed_stages": [], "source_success": {}, "source_requests": {},
                       "comparison_inputs": {},
                       "experiment": self.settings.experiment_snapshot(top_k=k),
                       "required_sources": ["arxiv", "openalex"],
                       "optional_sources": [s for s in self.searchers if s not in {"arxiv", "openalex"}],
                       "http_requests": {"source_search": 0, "download": 0, "total": 0},
                       "cache_hits": {"download": 0, "conversion": 0}, "llm_usage": {},
                       "replacements": [], "replacement_attempts": [],
                       "analysis_paper_ids": [], "attempted_paper_ids": [],
                       "target_coverage": {}, "candidate_pool": {},
                       "frozen_input": False, "injected_selection": self._injected_selection,
                       "model_provenance": ("synthetic_fixture" if self.settings.mode == "demo" else
                                            "injected" if self._injected_llm else "configured_chat_client"),
                       "synthetic": self.settings.mode == "demo"}
        self.store.save(run)
        return run

    def _finish(self, run, stage, start, before, *, successes=0, requests=0):
        usage = _delta(before, _usage(self.llm))
        for key, value in usage.items():
            run.metrics["llm_usage"][key] = run.metrics["llm_usage"].get(key, 0) + value
        run.metrics["physical_llm_requests"] = run.metrics["llm_usage"].get("requests", 0)
        timing = StageTiming(stage=stage, duration_seconds=time.perf_counter() - start,
                             request_count=requests + usage.get("requests", 0),
                             success_count=successes,
                             error_count=max(0, len(run.errors) - sum(t.error_count for t in run.timings if t.stage != "total")))
        run.timings.append(timing)
        run.metrics["completed_stages"].append(stage)
        label = {"search": "检索", "selection": "论文筛选", "fulltexts": "全文处理",
                 "summarize": "单篇分析", "report": "综合报告"}.get(stage, stage)
        # A readable report can coexist with coverage or validation gaps. Stage
        # success counts usable outputs; report_valid remains the strict metric.
        message = ("综合报告阶段结束，已生成 1 份可读报告。" if successes else
                   "综合报告阶段结束，未形成可读报告。") if stage == "report" else (
                       f"{label}阶段结束，可用结果 {successes} 项。")
        self.store.event(run.run_id, stage, status=run.status, timing=timing.model_dump(),
                         message=message, llm_usage=usage)
        self.store.save(run)
        return run

    def _require(self, run: PipelineResult, stage: str) -> None:
        if stage not in run.metrics.get("completed_stages", []):
            raise ValueError(f"必须先完成 {stage} 阶段，才能调用这个工具")

    def _refresh_target_coverage(self, run: PipelineResult, stage: str) -> None:
        """Record actual target traceability at each real pipeline stage."""
        coverage = run.metrics.get("target_coverage")
        if not isinstance(coverage, dict) or not coverage.get("targets"):
            return
        papers = {paper.paper_id: paper for paper in run.papers}
        selected_ids = [paper.paper_id for paper in run.selected_papers]
        selected_set = set(selected_ids)
        analysis_ids = [
            value for value in run.metrics.get("analysis_paper_ids", []) if isinstance(value, str)
        ]
        analysis_set = set(analysis_ids)
        summaries = {summary.paper_id: summary for summary in run.summaries}
        complete_scope = "demo_fixture" if run.mode == "demo" else "fulltext"
        report_ids = (
            [reference.paper_id for reference in run.report.references]
            if run.report is not None else []
        )
        report_set = set(report_ids)
        for item in coverage["targets"]:
            direct = [
                paper_id for paper_id in item.get("direct_title_paper_ids", [])
                if isinstance(paper_id, str)
            ]
            complete, partial, summarized = [], [], []
            fulltext_summaries = []
            usable_partial_summaries, failed_summaries, missing_summaries = [], [], []
            complete_summaries = []
            for paper_id in direct:
                paper = papers.get(paper_id)
                if paper is not None and paper_id in analysis_set:
                    if self._complete(paper):
                        complete.append(paper_id)
                    elif self._readable(paper):
                        partial.append(paper_id)
                summary = summaries.get(paper_id)
                status = self._summary_status(summary, complete_scope)
                if status == "complete":
                    complete_summaries.append(paper_id)
                elif status == "usable_partial":
                    usable_partial_summaries.append(paper_id)
                elif status == "failed":
                    failed_summaries.append(paper_id)
                elif status == "missing" and paper_id in analysis_set:
                    missing_summaries.append(paper_id)
                if summary is not None and status in {"complete", "usable_partial"}:
                    summarized.append(paper_id)
                if summary is not None and summary.summary_scope == complete_scope and not summary.errors:
                    fulltext_summaries.append(paper_id)
            item.update(
                selected_paper_ids=[paper_id for paper_id in direct if paper_id in selected_set],
                analysis_paper_ids=[paper_id for paper_id in direct if paper_id in analysis_set],
                complete_fulltext_paper_ids=complete,
                partial_fulltext_paper_ids=partial,
                summarized_paper_ids=summarized,
                fulltext_summary_paper_ids=fulltext_summaries,
                partial_summary_paper_ids=usable_partial_summaries,
                complete_summary_paper_ids=complete_summaries,
                usable_partial_summary_paper_ids=usable_partial_summaries,
                failed_summary_paper_ids=failed_summaries,
                missing_summary_paper_ids=missing_summaries,
                report_paper_ids=[paper_id for paper_id in direct if paper_id in report_set],
                summary_status_counts={
                    "complete": len(complete_summaries),
                    "usable_partial": len(usable_partial_summaries),
                    "failed": len(failed_summaries),
                    "missing": len(missing_summaries),
                },
            )
            if not direct:
                related = item.get("related_title_paper_ids") or []
                abstract = item.get("abstract_mention_paper_ids") or []
                item["coverage_reason"] = (
                    "related_title_only" if related
                    else "abstract_mention_only" if abstract else "no_name_clue"
                )
            elif stage != "search" and not any(paper_id in selected_set for paper_id in direct):
                item["coverage_reason"] = "direct_not_selected_by_llm"
            elif direct and not item["analysis_paper_ids"] and stage in {"fulltexts", "summarize", "report"}:
                item["coverage_reason"] = "selected_but_no_readable_fulltext"
            elif failed_summaries:
                item["coverage_reason"] = "summary_failed"
            elif missing_summaries:
                item["coverage_reason"] = "summary_missing"
            elif usable_partial_summaries:
                item["coverage_reason"] = "usable_partial_summary"
            elif complete_summaries:
                item["coverage_reason"] = "complete_summary"
            else:
                item["coverage_reason"] = "pending"
        coverage.update(
            selected_paper_ids=selected_ids,
            analysis_paper_ids=analysis_ids,
            report_reference_ids=report_ids,
            stage=stage,
        )
        if run.metrics.get("report_valid") is not None:
            coverage["report_valid"] = bool(run.metrics["report_valid"])

    async def _map(self, function: Callable, values: list[Any]):
        if self.settings.processing == "serial":
            return [await function(value) for value in values]
        return await asyncio.gather(*(function(value) for value in values))

    async def search_papers(self, idea: str, k: int = 5, query: str = "") -> PipelineResult:
        async with self._operation_gate:
            return await self._search_papers(idea, k, query)

    async def _search_papers(self, idea: str, k: int = 5, query: str = "") -> PipelineResult:
        run = self._new(idea, k, query)
        start, before = time.perf_counter(), _usage(self.llm)
        run.status = "searching"
        try:
            explicit_query = query.strip()
            if explicit_query:
                # A caller-supplied English query is a contract, not a hint for
                # the planner. Never bill a model call that could rewrite it.
                plan = {"queries": [explicit_query], "ranking_query": explicit_query,
                        "mode": "explicit", "warnings": [], "errors": []}
            else:
                plan = await self.query_planner(run.idea, settings=self.settings,
                                                llm=self._model() if self.settings.mode == "demo" or self.llm is not None or self.settings.llm_model else None)
            if not isinstance(plan, dict):
                raise ValueError("查询规划返回了无效结构")
            plan = dict(plan)
            raw_queries = plan.get("queries", [])
            queries = [
                " ".join(value.split()) for value in raw_queries
                if isinstance(value, str) and value.strip()
            ] if isinstance(raw_queries, list) else []
            plan["warnings"] = [
                warning for warning in plan.get("warnings", []) if isinstance(warning, str)
            ] if isinstance(plan.get("warnings"), list) else []
            if len(queries) > 3:
                queries = queries[:3]
                plan["warnings"].append("规划器返回超过三条检索词，已按来源请求规模保留前三条。")
            existing_target_audit = plan.get("target_audit")
            targets, target_audit = normalize_explicit_targets(run.idea, plan.get("explicit_targets", []))
            if isinstance(existing_target_audit, dict) and isinstance(existing_target_audit.get("rejected"), list):
                # Preserve planner rejections while re-validating accepted names.
                target_audit["rejected"] = [
                    *existing_target_audit["rejected"], *target_audit["rejected"]
                ]
            target_queries: dict[str, str] = {}
            for target in targets:
                query = next((value for value in queries if target_in_text(target, value)), None)
                if query:
                    target_queries[target] = query
            covered_targets = list(target_queries)
            uncovered_targets = [target for target in targets if target not in target_queries]
            if uncovered_targets:
                plan["warnings"].append(
                    f"有 {len(uncovered_targets)} 个点名目标没有实际执行的定向查询；目标记录保留，检索覆盖不足。"
                )
            plan.update(
                queries=queries, explicit_targets=targets, target_queries=target_queries,
                query_covered_targets=covered_targets,
                query_uncovered_targets=uncovered_targets, target_audit=target_audit,
            )
            run.queries = queries
            run.metrics["query_plan"] = plan
            run.metrics["query_degraded"] = bool(plan.get("errors") or plan.get("mode") == "english_fallback")
            _add_errors(run, [
                ErrorInfo.model_validate(error) for error in plan.get("errors", [])
                if isinstance(error, dict)
            ])
            if not run.queries:
                run.errors.append(ErrorInfo(code="translation_required", message="请提供英文检索词，或配置翻译模型。", stage="search"))
                run.status = "failed"
                return self._finish(run, "search", start, before)
            ranking_query = str(plan.get("ranking_query") or run.queries[0])
            plan["ranking_query"] = ranking_query
            run.query = run.queries[0]
        except Exception as exc:
            run.errors.append(_failure(exc, "search"))
            run.status = "failed"
            return self._finish(run, "search", start, before)

        targets = plan.get("explicit_targets", [])
        source_query_plans = {
            source: build_source_queries(source, run.queries, targets)
            for source in self.searchers
        }
        run.metrics["source_query_audit"] = {source: [] for source in self.searchers}

        async def source_search(source):
            papers, count = [], 0
            self.store.event(run.run_id, f"{source}_search", event="start", source=source,
                             message=f"正在检索 {source} 学术元数据。")
            async def on_request(request):
                nonlocal count
                count += 1
            entries = source_query_plans.get(source, [])
            try:
                async with self._source_gate, asyncio.timeout(
                    self.settings.http_timeout if source == "crossref" else None,
                ):
                    if self.settings.mode == "demo":
                        for entry in entries:
                            audit_item = {**entry, "result_count": 0, "error_code": None}
                            batch = await self.searchers[source](
                                entry["executed"], self.settings.source_limit,
                                settings=self.settings, client=None,
                            )
                            audit_item["result_count"] = len(batch)
                            run.metrics["source_query_audit"][source].append(audit_item)
                            papers.extend(batch)
                    else:
                        async with httpx.AsyncClient(timeout=self.settings.http_timeout,
                                                 proxy=self.settings.http_proxy or None,
                                                 trust_env=False,
                                                 follow_redirects=False,
                                                 event_hooks={"request": [on_request]}) as client:
                            for entry in entries:
                                audit_item = {**entry, "result_count": 0, "error_code": None}
                                try:
                                    batch = await self.searchers[source](
                                        entry["executed"], self.settings.source_limit,
                                        settings=self.settings, client=client,
                                    )
                                except Exception as exc:
                                    info = getattr(exc, "error_info", None)
                                    audit_item["error_code"] = (
                                        info.code if isinstance(info, ErrorInfo)
                                        else type(exc).__name__
                                    )
                                    run.metrics["source_query_audit"][source].append(audit_item)
                                    raise
                                audit_item["result_count"] = len(batch)
                                run.metrics["source_query_audit"][source].append(audit_item)
                                papers.extend(batch)
                run.metrics["source_success"][source] = True
                run.source_counts[source] = len(papers)
                return papers
            except Exception as exc:
                run.metrics["source_success"][source] = False
                run.source_counts[source] = len(papers)
                failure = _failure(exc, "search")
                failure.details["source"] = source
                run.errors.append(failure)
                return papers
            finally:
                run.metrics["source_requests"][source] = count
                self.store.event(run.run_id, f"{source}_search", event="finish", source=source,
                                 success=run.metrics["source_success"].get(source, False),
                                 result_count=len(papers), requests=count,
                                 message=(f"{source} 检索完成，返回 {len(papers)} 条元数据。"
                                          if run.metrics["source_success"].get(source, False)
                                          else f"{source} 检索未完成，已保留 {len(papers)} 条元数据。"))

        batches = await self._map(source_search, list(self.searchers))
        plan["source_queries"] = run.metrics.get("source_query_audit", {})
        run.metrics["query_plan"] = plan
        ranked = merge_dedupe_rank([paper for batch in batches for paper in batch], ranking_query)
        run.metrics["retrieved_count"] = sum(run.source_counts.values())
        run.metrics["unique_count"] = len(ranked)
        run.metrics["source_coverage"] = {
            source: {"retrieved_count": run.source_counts.get(source, 0),
                     "merged_count": sum(source in p.sources for p in ranked),
                     "exclusive_count": sum(set(p.sources) == {source} for p in ranked),
                     "with_abstract_count": sum(source in p.sources and bool(p.abstract.strip()) for p in ranked)}
            for source in self.searchers
        }
        run.metrics["merged_count"] = len(ranked)
        # Real semantic ranking sees every deduplicated candidate. Offline demo
        # fixtures do not load an embedding model.
        if self.settings.ranker == "semantic" and run.mode != "demo":
            ranked = await asyncio.to_thread(
                enrich_cached_author_keywords, ranked, self.settings.pdf_dir,
            )
            self.store.event(run.run_id, "semantic_ranker", event="start",
                             requested_ranker="semantic", candidate_count=len(ranked))
            ranked, ranking_audit = await semantic_rerank(ranking_query, ranked)
            self.store.event(
                run.run_id, "semantic_ranker",
                event="finish" if ranking_audit.get("actual_ranker") == "semantic" else "fallback",
                requested_ranker="semantic",
                actual_ranker=ranking_audit.get("actual_ranker"),
                model_name=ranking_audit.get("model_name"),
                fallback_reason=ranking_audit.get("fallback_reason"),
                message=ranking_audit.get("fallback_message") or "语义排序完成。",
                candidate_count=len(ranked),
                duration_seconds=ranking_audit.get("duration_seconds"),
            )
        else:
            ranking_audit = {
                "requested_ranker": "keyword", "actual_ranker": "keyword",
                "model_name": None, "fallback_reason": None, "fallback_message": None,
                "candidate_count": len(ranked), "encoded_count": 0, "cache_hits": 0,
                "duration_seconds": 0.0,
            }
        def input_digest(papers):
            records = [{"paper_id": p.paper_id, "text": _paper_text(p), "year": p.year}
                       for p in sorted(papers, key=lambda p: p.paper_id)]
            return hashlib.sha256(json.dumps({"query": ranking_query, "records": records},
                                             ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()

        run.metrics["comparison_inputs"] = {"candidate_content_sha256": input_digest(ranked)}
        if self.settings.cross_encoder_enabled and run.mode != "demo":
            ranked, cross_audit = await cross_encoder_rerank(ranking_query, ranked)
            ranking_audit["cross_encoder"] = cross_audit
            ranking_audit["duration_seconds"] += cross_audit.get("duration_seconds", 0.0)
            self.store.event(run.run_id, "semantic_ranker", event="cross_encoder",
                             applied=cross_audit["applied"], method=cross_audit["method"],
                             message="查询与论文联合重排完成。" if cross_audit["applied"] else "联合重排未执行，保留原排序。")
        if self.settings.value_ranking_enabled:
            ranked, value_audit = value_rerank(
                ranked, cached_paper_vectors(ranked[:40]), as_of=datetime.now(timezone.utc).date(),
                prefer_recent=bool(re.search(r"近期|最新|近年|\brecent\b|\blatest\b", run.idea, re.I)),
                anchor_count=run.top_k,
            )
            ranking_audit["value_ranking"] = value_audit
            self.store.event(run.run_id, "semantic_ranker", event="value_ranking",
                             applied=value_audit["applied"], method=value_audit["method"],
                             message="参考价值与去冗余调整完成。" if value_audit["applied"] else "参考价值调整未执行，保留原相关性顺序。")
        # Keep all ranked candidates for PDF fallback; only the first 20 go to the Agent.
        full_ranked = ranked
        coverage = match_explicit_targets(targets, full_ranked) if targets else {}
        if coverage:
            query_map = plan.get("target_queries", {})
            target_execution: dict[str, list[dict[str, Any]]] = {}
            for source, entries in run.metrics.get("source_query_audit", {}).items():
                if not isinstance(entries, list):
                    continue
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    for target in entry.get("targets", []) if isinstance(entry.get("targets"), list) else []:
                        if not isinstance(target, str):
                            continue
                        target_execution.setdefault(target, []).append({
                            "source": source,
                            "planned": entry.get("planned"),
                            "executed": entry.get("executed"),
                            "mode": entry.get("mode"),
                            "field": entry.get("field"),
                            "result_count": entry.get("result_count"),
                            "error_code": entry.get("error_code"),
                        })
            for item in coverage.get("targets", []):
                item["query"] = query_map.get(item["target"])
                item["query_covered"] = bool(item.get("query"))
                item["query_execution"] = target_execution.get(item["target"], [])
            coverage["query_covered_targets"] = list(plan.get("query_covered_targets", []))
            coverage["query_uncovered_targets"] = list(plan.get("query_uncovered_targets", []))
            coverage["source_query_audit"] = run.metrics.get("source_query_audit", {})
            for paper in full_ranked:
                matches = coverage.get("paper_matches", {}).get(paper.paper_id, {})
                direct = list(matches.get("direct_targets", []))
                related = list(matches.get("related_targets", []))
                abstract = list(matches.get("abstract_targets", []))
                if direct or related or abstract:
                    paper.metadata["target_matches"] = {
                        "direct_title": direct, "related_title": related,
                        "abstract_only": abstract,
                    }
        selector_pool = full_ranked[:SELECTOR_CANDIDATE_LIMIT]
        pool_audit = self._selector_candidate_pool(run, full_ranked)
        selector_ids = {paper.paper_id for paper in selector_pool}
        for item in coverage.get("targets", []):
            item["selector_pool_direct_paper_ids"] = [
                paper_id for paper_id in item.get("direct_title_paper_ids", [])
                if paper_id in selector_ids
            ]
            item["selector_pool_related_paper_ids"] = [
                paper_id for paper_id in item.get("related_title_paper_ids", [])
                if paper_id in selector_ids
            ]
        coverage["selector_pool_ids"] = [paper.paper_id for paper in selector_pool]
        ranking_audit["candidate_count_before_truncation"] = len(full_ranked)
        ranking_audit["candidate_count_after_truncation"] = len(selector_pool)
        ranking_audit["selector_input_count"] = len(selector_pool)
        ranking_audit["full_candidate_count"] = len(full_ranked)
        ranking_audit["author_keyword_paper_count"] = sum(
            bool(paper.metadata.get("author_keywords")) for paper in full_ranked
        )
        run.metrics["ranking"] = ranking_audit
        run.metrics["comparison_inputs"]["selector_candidate_content_sha256"] = input_digest(selector_pool)
        run.papers = full_ranked
        run.metrics.update(
            candidate_pool=pool_audit, target_coverage=coverage,
            downstream_candidate_count=len(selector_pool),
            full_candidate_count=len(full_ranked),
            merged_candidate_count=pool_audit["merged_candidate_count"],
        )
        self._refresh_target_coverage(run, "search")
        count = sum(run.metrics["source_requests"].values())
        run.metrics["http_requests"].update(source_search=count, total=count)
        run.status = "searched" if run.papers else "failed"
        return self._finish(run, "search", start, before, successes=len(run.papers), requests=count)

    async def select_top_k_papers(self, run_id: str) -> PipelineResult:
        async with self._lock(run_id):
            run = self._load(run_id)
            self._require(run, "search")
            if "selection" in run.metrics["completed_stages"]:
                return run
            start, before = time.perf_counter(), _usage(self.llm)
            coverage = run.metrics.get("target_coverage")
            coverage = coverage if isinstance(coverage, dict) else {}
            targets = [
                value for value in coverage.get("explicit_targets", []) if isinstance(value, str)
            ]
            selector_pool = run.papers[:SELECTOR_CANDIDATE_LIMIT]
            run.metrics["candidate_pool"] = self._selector_candidate_pool(run, run.papers)
            run.metrics["downstream_candidate_count"] = len(selector_pool)
            run.metrics.setdefault("ranking", {})["selector_input_count"] = len(selector_pool)
            coverage["selector_pool_ids"] = [paper.paper_id for paper in selector_pool]
            selector_ids = set(coverage["selector_pool_ids"])
            for item in coverage.get("targets", []):
                item["selector_pool_direct_paper_ids"] = [
                    paper_id for paper_id in item.get("direct_title_paper_ids", [])
                    if paper_id in selector_ids
                ]
                item["selector_pool_related_paper_ids"] = [
                    paper_id for paper_id in item.get("related_title_paper_ids", [])
                    if paper_id in selector_ids
                ]
            run.metrics["target_coverage"] = coverage
            self.store.event(run_id, "selector", event="start", agent="llm_selector",
                             synthetic=run.mode == "demo", candidate_count=len(selector_pool),
                             full_candidate_count=len(run.papers), explicit_targets=targets)
            try:
                async with self._llm_gate:
                    if self._injected_selection:
                        selected = await self.selector(
                            run.idea, selector_pool, run.top_k,
                            settings=self.settings, llm=self._model(),
                        )
                    else:
                        selected = await self.selector(
                            run.idea, selector_pool, run.top_k,
                            settings=self.settings, llm=self._model(),
                            targets=targets, target_matches=coverage,
                        )
                run.selected_papers = selected
                run.metrics["selector_degraded"] = any(p.metadata.get("selection", {}).get("degraded") for p in run.selected_papers)
                run.metrics["selection"] = {
                    "selector_input_ids": [paper.paper_id for paper in selector_pool],
                    "llm_selected_ids": [paper.paper_id for paper in run.selected_papers],
                    "llm_ranking": [
                        {"paper_id": paper.paper_id, "rank": paper.rank}
                        for paper in run.selected_papers
                    ],
                    "target_protections": (run.metrics.get("candidate_pool") or {}).get("target_protections", []),
                }
                run.status = "selected" if run.selected_papers else "failed"
                _add_errors(run, [error for p in run.selected_papers for error in p.errors])
                self._refresh_target_coverage(run, "selection")
            except Exception as exc:
                run.errors.append(_failure(exc, "selection"))
                run.status = "failed"
            self.store.event(run_id, "selector", event="finish", agent="llm_selector",
                             selected_ids=[p.paper_id for p in run.selected_papers], status=run.status)
            return self._finish(run, "selection", start, before, successes=len(run.selected_papers))

    def _selector_candidate_pool(self, run: PipelineResult, papers: list[Paper]) -> dict[str, Any]:
        ids = [paper.paper_id for paper in papers[:SELECTOR_CANDIDATE_LIMIT]]
        return {
            "mode": "ranked_top_n", "requested_k": run.top_k,
            "required_candidate_count": min(run.top_k, len(ids)),
            "full_candidate_count": len(papers), "merged_candidate_count": len(papers),
            "selector_input_count": len(ids), "base_pool_ids": ids,
            "selector_pool_ids": ids, "target_protections": [],
            "excluded_direct_paper_ids": [], "legacy_limits_applied": False,
            "candidate_limit": SELECTOR_CANDIDATE_LIMIT,
            "configured_candidate_limit": self.settings.candidate_limit,
            "excluded_by_candidate_limit": [p.paper_id for p in papers[SELECTOR_CANDIDATE_LIMIT:]],
            "merged_candidate_limit": self.settings.merged_candidate_limit,
        }

    @staticmethod
    def _summary_has_content(summary: PaperSummary) -> bool:
        return bool(
            summary.overview.strip() or summary.deep_analysis.strip()
            or summary.research_question.strip() or summary.core_idea.strip()
            or summary.relevance.strip() or summary.methods or summary.experiments
            or summary.findings or summary.limitations or summary.author_claims
            or summary.system_inferences or summary.speculative_ideas or summary.evidence
        )

    @classmethod
    def _summary_status(cls, summary: PaperSummary | None, complete_scope: str) -> str:
        """Derived display/audit state; machine scope and errors stay untouched."""
        if summary is None:
            return "missing"
        if summary.summary_scope == "failed" or not cls._summary_has_content(summary):
            return "failed"
        complete = bool(
            summary.summary_scope == complete_scope
            and not summary.errors
            and summary.overview.strip()
            and summary.deep_analysis.strip()
        )
        return "complete" if complete else "usable_partial"

    @staticmethod
    def _readable(paper: Paper) -> bool:
        if not paper.markdown_path:
            return False
        try:
            path = Path(paper.markdown_path)
            if path.stat().st_size > 64 * 1024 * 1024:
                return False
            return bool(path.read_text(encoding="utf-8").strip())
        except (OSError, UnicodeError, ValueError):
            pass
        return False

    @staticmethod
    def _has_pdf(paper: Paper) -> bool:
        """Acquisition is independent of Markdown conversion and analysis quality."""
        if not paper.pdf_path:
            return False
        try:
            with Path(paper.pdf_path).open("rb") as document:
                return document.read(5) == b"%PDF-"
        except OSError:
            return False

    @classmethod
    def _complete(cls, paper: Paper) -> bool:
        return bool(cls._readable(paper) and cls._has_pdf(paper) and paper.page_map
                    and paper.status == "converted" and paper.fulltext_quality.get("complete") is True)

    async def prepare_fulltexts(self, run_id: str) -> PipelineResult:
        async with self._lock(run_id):
            run = self._load(run_id)
            self._require(run, "selection")
            if not run.selected_papers:
                raise ValueError("没有可用的入选论文，请查看筛选错误。")
            if "fulltexts" in run.metrics["completed_stages"]:
                return run
            start, before = time.perf_counter(), _usage(self.llm)
            deadline = start + self.settings.fulltext_timeout
            run_settings = self._settings_for(run)
            attempted: dict[str, Paper] = {}
            attempt_order: list[str] = []
            coverage = run.metrics.get("target_coverage")
            coverage = coverage if isinstance(coverage, dict) else {}

            async def prepare(paper):
                result = paper.model_copy(deep=True)
                attempt_order.append(paper.paper_id)
                title = paper.title or paper.paper_id
                detail = {"paper_id": paper.paper_id, "title": title}
                self.store.event(run_id, "fulltext_paper", event="queued", step="download",
                                 message=f"等待下载《{title}》。", **detail)
                try:
                    async with asyncio.timeout(max(0, deadline - time.perf_counter())):
                        async with self._download_gate:
                            async with self._activity(run_id, "fulltext_paper", f"正在下载《{title}》",
                                                      step="download", **detail):
                                result = await self.download(result, settings=run_settings)
                        self.store.event(run_id, "fulltext_paper", event="finish", step="download",
                                         message=(f"《{title}》PDF 已取得。" if self._has_pdf(result)
                                                  else f"《{title}》未取得可用 PDF，将按候选顺序尝试替补。"),
                                         status=result.status, **detail)
                        if self._has_pdf(result):
                            self.store.event(run_id, "fulltext_paper", event="queued", step="conversion",
                                             message=f"等待转换《{title}》的 PDF。", **detail)
                            async with self._convert_gate:
                                async with self._activity(run_id, "fulltext_paper", f"正在转换《{title}》为 Markdown",
                                                          step="conversion", **detail):
                                    result = await self.convert(result, settings=run_settings)
                except TimeoutError:
                    result.status = "fulltext_timeout"
                    result.error = "全文处理阶段总时限已到，保留已取得的材料。"
                    result.errors.append(ErrorInfo(
                        code="fulltext_timeout", message=result.error, stage="fulltexts",
                        paper_id=paper.paper_id, retryable=True,
                    ))
                except Exception as exc:
                    result.status, result.error = "failed", "全文处理失败"
                    result.errors.append(_failure(exc, "fulltexts", paper.paper_id))
                finally:
                    attempted[result.paper_id] = result
                    run.papers = [attempted.get(p.paper_id, p) for p in run.papers]
                    run.metrics.update(attempted_paper_ids=list(attempt_order), attempted_count=len(attempt_order))
                    _add_errors(run, result.errors)
                    self.store.save(run)
                self.store.event(run_id, "fulltext_paper", paper_id=paper.paper_id,
                                 title=title, event="finish", step="fulltext",
                                 message=(f"《{title}》全文处理完成。" if self._complete(result)
                                          else f"《{title}》已保留部分正文。" if self._readable(result)
                                          else f"《{title}》没有可分析正文，将在预算内按候选顺序尝试替补。"),
                                 status=result.status, complete=self._complete(result),
                                 error_codes=[error.code for error in result.errors])
                return result

            async def prepare_initial(item):
                index, paper = item
                original = paper.model_copy(deep=True)
                original.metadata["fulltext_provenance"] = {
                    "role": "original", "attempt_order": index + 1,
                    "original_paper_id": paper.paper_id,
                }
                return await prepare(original)

            initial = await self._map(prepare_initial, list(enumerate(run.selected_papers)))
            acquired = [p for p in initial if self._readable(p)]
            acquired_ids = {p.paper_id for p in acquired}
            unavailable = [p for p in initial if p.paper_id not in acquired_ids]
            slots = [p.paper_id for p in unavailable]
            filled_slots: set[str] = set()
            original_ids = {p.paper_id for p in run.selected_papers}
            remaining = [p for p in run.papers if p.paper_id not in original_ids]
            replacements: list[dict[str, str]] = []
            replacement_attempts: list[dict[str, Any]] = []
            run.metrics.update(replacements=replacements, replacement_attempts=replacement_attempts)
            replacement_budget = self.settings.max_fulltext_attempts or 2 * run.top_k
            replacements_attempted = 0
            while (len(acquired) < run.top_k and remaining and replacements_attempted < replacement_budget
                   and time.perf_counter() < deadline):
                requested = min(run.top_k - len(acquired), replacement_budget - replacements_attempted)
                if requested <= 0:
                    break
                # The persisted candidate order is the ranking order. Never jump
                # ahead based on target hints, PDF URLs or conversion quality.
                batch = remaining[:requested]
                batch_ids = {paper.paper_id for paper in batch}
                remaining = [paper for paper in remaining if paper.paper_id not in batch_ids]
                replacements_attempted += len(batch)
                for paper in await self._map(prepare, batch):
                    complete_flag = self._complete(paper)
                    readable = self._readable(paper)
                    acquired_flag = self._has_pdf(paper)
                    original_id = next(
                        (slot for slot in slots if slot not in filled_slots), None
                    )
                    if readable:
                        role = "replacement_complete" if complete_flag else "replacement_partial"
                        if original_id is not None:
                            filled_slots.add(original_id)
                            replacements.append({
                                "original_paper_id": original_id,
                                "replacement_paper_id": paper.paper_id,
                            })
                        acquired.append(paper)
                    else:
                        role = "replacement_failed"
                    paper.metadata["fulltext_provenance"] = {
                        "role": role, "attempt_order": attempt_order.index(paper.paper_id) + 1,
                        "original_paper_id": original_id,
                    }
                    attempted[paper.paper_id] = paper
                    failure_codes = [
                        error.code for error in paper.errors if isinstance(error.code, str)
                    ]
                    replacement_attempts.append({
                        "attempt_order": len(replacement_attempts) + 1,
                        "replacement_paper_id": paper.paper_id,
                        "original_paper_id": original_id,
                        "status": paper.status,
                        "complete": complete_flag,
                        "pdf_acquired": acquired_flag,
                        "readable": readable,
                        "failure_code": failure_codes[0] if failure_codes else None,
                        "failure_codes": failure_codes,
                        "in_analysis": False,
                        "summary_scope": None,
                        "target_direct": any(
                            paper.paper_id in item.get("direct_title_paper_ids", [])
                            for item in coverage.get("targets", [])
                        ),
                        "open_access_url": bool(paper.pdf_url or paper.pdf_urls),
                    })
                    self.store.save(run)
            # Prefer readable bodies. If recovery is exhausted, preserve original
            # PDFs for their honest abstract-only fallback rather than lose them.
            readable_ids = {p.paper_id for p in acquired}
            analysis = (acquired + [p for p in initial if self._has_pdf(p)
                                    and p.paper_id not in readable_ids
                                    and p.paper_id not in filled_slots])[:run.top_k]
            complete = [paper for paper in analysis if self._complete(paper)]
            analysis_ids = {paper.paper_id for paper in analysis}
            for paper in initial:
                provenance = paper.metadata.get("fulltext_provenance", {})
                provenance["in_analysis"] = paper.paper_id in analysis_ids
                paper.metadata["fulltext_provenance"] = provenance
            for item in replacement_attempts:
                item["in_analysis"] = item["replacement_paper_id"] in analysis_ids
                result = attempted.get(item["replacement_paper_id"])
                if result is not None:
                    provenance = result.metadata.get("fulltext_provenance", {})
                    provenance["in_analysis"] = item["in_analysis"]
                    result.metadata["fulltext_provenance"] = provenance
            run.papers = [attempted.get(p.paper_id, p) for p in run.papers]
            run.metrics.update(
                replacements=replacements, replacement_attempts=replacement_attempts,
                analysis_paper_ids=[p.paper_id for p in analysis],
                attempted_paper_ids=attempt_order,
                attempted_count=len(attempt_order),
                replacement_attempt_count=len(replacement_attempts),
                partial_replacement_ids=[
                    item["replacement_paper_id"] for item in replacement_attempts
                    if item["in_analysis"] and not item["complete"]
                ],
                fulltext_count=len(complete),
                pdf_acquired_count=sum(self._has_pdf(p) for p in analysis),
                downloaded_pdf_count=sum(self._has_pdf(p) for p in attempted.values()),
                readable_count=len(acquired),
                fulltext_attempt_limit=replacement_budget,
                fulltext_timeout_seconds=self.settings.fulltext_timeout,
                fulltext_time_limit_reached=time.perf_counter() >= deadline,
                fulltext_attempt_limit_reached=bool(
                    remaining and len(acquired) < run.top_k and replacements_attempted >= replacement_budget),
                replacement_candidates_remaining=[p.paper_id for p in remaining],
                partial_fulltext_count=sum(
                    self._readable(p) and not self._complete(p) for p in analysis
                ),
            )
            for paper in attempted.values():
                _add_errors(run, paper.errors)
            run.metrics.setdefault("comparison_inputs", {})["pdf_sha256_by_paper"] = {
                p.paper_id: p.metadata.get("downloads", {}).get("sha256") for p in analysis}
            downloads = sum(int(p.metadata.get("downloads", {}).get("request_count", 0)) for p in attempted.values())
            run.metrics["http_requests"]["download"] = downloads
            run.metrics["http_requests"]["total"] += downloads
            run.metrics["cache_hits"] = {
                "download": sum(bool(p.metadata.get("downloads", {}).get("cache_hit")) for p in attempted.values()),
                "conversion": sum(bool(p.fulltext_quality.get("cache_hit")) for p in attempted.values()),
            }
            self._refresh_target_coverage(run, "fulltexts")
            run.status = "fulltexts_ready" if analysis else "failed"
            return self._finish(run, "fulltexts", start, before, successes=len(complete), requests=downloads)

    async def summarize_selected_papers(self, run_id: str) -> PipelineResult:
        async with self._lock(run_id):
            run = self._load(run_id)
            self._require(run, "fulltexts")
            if "summarize" in run.metrics["completed_stages"]:
                return run
            start, before = time.perf_counter(), _usage(self.llm)
            by_id = {p.paper_id: p for p in run.papers}
            total = len(run.metrics["analysis_paper_ids"])
            finished = usable = 0
            for paper_id in run.metrics["analysis_paper_ids"]:
                self.store.event(run_id, "research_summarize", event="queued", paper_id=paper_id,
                                 title=by_id[paper_id].title, total=total,
                                 message=f"等待分析《{by_id[paper_id].title}》。")
            async def summarize(paper_id):
                nonlocal finished, usable
                title = by_id[paper_id].title or paper_id
                if self.settings.paper_analysis_strategy in {"evidence", "evidence_fast"}:
                    # English query planning is already part of the research flow.
                    # Keep a specific English user question when available.
                    by_id[paper_id].metadata["evidence_query"] = (
                        run.query if any("\u4e00" <= c <= "\u9fff" for c in run.idea) and run.query
                        else run.idea
                    )
                try:
                    async with self._analysis_gate, self._activity(
                        run_id, "research_summarize", f"正在分析《{title}》并等待模型响应",
                        paper_id=paper_id, title=title, total=total,
                        agent="llm_research_analyst", synthetic=run.mode == "demo",
                    ):
                        value = await self.summarize(run.idea, by_id[paper_id],
                                                     settings=self._settings_for(run),
                                                     llm=_AnalysisClient(self._model(), self._llm_gate))
                except Exception as exc:
                    value = PaperSummary(paper_id=paper_id, summary_scope="failed",
                                         errors=[_failure(exc, "summarize", paper_id)])
                finished += 1
                available = value.summary_scope != "failed" and self._summary_has_content(value)
                usable += int(available)
                self.store.event(run_id, "research_summarize", event="finish", paper_id=paper_id,
                                 title=title, completed=finished, usable=usable, total=total,
                                 message=(f"《{title}》分析{'完成' if available else '失败'}；"
                                          f"已结束 {finished}/{total} 篇，可用笔记 {usable} 篇。"),
                                 error_codes=[error.code for error in value.errors],
                                 agent="llm_research_analyst", scope=value.summary_scope)
                return value
            run.summaries = await self._map(summarize, run.metrics["analysis_paper_ids"])
            _add_errors(run, [error for summary in run.summaries for error in summary.errors])
            complete_scope = "demo_fixture" if run.mode == "demo" else "fulltext"
            statuses = {
                summary.paper_id: self._summary_status(summary, complete_scope)
                for summary in run.summaries
            }
            status_counts: dict[str, int] = {}
            for status in statuses.values():
                status_counts[status] = status_counts.get(status, 0) + 1
            run.metrics["summary_status_by_paper"] = statuses
            run.metrics["complete_summary_ids"] = [
                paper_id for paper_id, status in statuses.items() if status == "complete"
            ]
            run.metrics["usable_partial_summary_ids"] = [
                paper_id for paper_id, status in statuses.items() if status == "usable_partial"
            ]
            run.metrics["failed_summary_ids"] = [
                paper_id for paper_id, status in statuses.items() if status == "failed"
            ]
            run.metrics["missing_summary_ids"] = [
                paper_id for paper_id in run.metrics["analysis_paper_ids"]
                if paper_id not in statuses
            ]
            if run.metrics["missing_summary_ids"]:
                status_counts["missing"] = len(run.metrics["missing_summary_ids"])
            run.metrics["summary_status_counts"] = status_counts
            run.metrics["complete_summary_count"] = len(run.metrics["complete_summary_ids"])
            run.metrics["usable_partial_summary_count"] = len(run.metrics["usable_partial_summary_ids"])
            run.metrics["summarized_count"] = (
                run.metrics["complete_summary_count"] + run.metrics["usable_partial_summary_count"]
            )
            run.metrics["fulltext_summary_count"] = sum(
                summary.summary_scope == "fulltext"
                and not summary.errors
                and bool(summary.overview.strip())
                and bool(summary.deep_analysis.strip())
                for summary in run.summaries
            )
            run.metrics["analysis_strategy"] = (
                "grounded_fulltext" if any(p.metadata.get("research_audit", {}).get("strategy") == "grounded_fulltext"
                                          for p in by_id.values()) else
                "evidence_context" if any(p.metadata.get("research_audit", {}).get("strategy") == "evidence_context"
                                         for p in by_id.values()) else
                "section_map_reduce" if any(p.metadata.get("research_audit", {}).get("strategy") == "section_map_reduce"
                                             for p in by_id.values()) else "direct_paper_reports")
            run.metrics["paper_analysis"] = {
                paper_id: dict(paper.metadata["research_audit"])
                for paper_id, paper in by_id.items()
                if isinstance(paper.metadata.get("research_audit"), dict)
            }
            summaries_by_id = {summary.paper_id: summary for summary in run.summaries}
            for item in run.metrics.get("replacement_attempts", []):
                if not isinstance(item, dict):
                    continue
                summary = summaries_by_id.get(item.get("replacement_paper_id"))
                if summary is not None:
                    item["summary_scope"] = summary.summary_scope
                    item["summary_complete"] = self._summary_status(summary, complete_scope) == "complete"
            self._refresh_target_coverage(run, "summarize")
            run.status = "summarized" if run.summaries else "failed"
            return self._finish(run, "summarize", start, before,
                                successes=run.metrics.get("summarized_count", 0))

    async def generate_research_report(self, run_id: str) -> PipelineResult:
        async with self._lock(run_id):
            run = self._load(run_id)
            self._require(run, "summarize")
            if "report" in run.metrics["completed_stages"]:
                return run
            start, before = time.perf_counter(), _usage(self.llm)
            available_count = sum(s.summary_scope != "failed" and self._summary_has_content(s)
                                  for s in run.summaries)
            run.metrics["report_input_audit"] = {
                "strategy": "complete_paper_reports", "compacted": False,
                "reports": [{"paper_id": summary.paper_id, "markdown_chars": len(summary.markdown)}
                            for summary in run.summaries
                            if summary.summary_scope != "failed" and self._summary_has_content(summary)],
            }
            report_options = {}
            if self.report is generate_report:
                report_options["audit"] = run.metrics["report_generation"] = {}
            try:
                async with self._llm_gate:
                    async with self._activity(run_id, "research_report",
                                              f"正在基于 {available_count}/{len(run.summaries)} 份可用笔记生成综合报告并等待模型响应",
                                              agent="llm_research_analyst", synthetic=run.mode == "demo"):
                        run.report = await self.report(run.idea, run.summaries,
                                                        settings=self._settings_for(run), llm=self._model(),
                                                        **report_options)
                _add_errors(run, run.report.errors)
            except Exception as exc:
                run.errors.append(_failure(exc, "report"))
            report = run.report
            available = {
                s.paper_id for s in run.summaries
                if s.summary_scope != "failed" and self._summary_has_content(s)
            }
            expected_scope = "demo_fixture" if run.mode == "demo" else "fulltext"
            summary_inputs_valid = bool(run.summaries) and all(
                summary.summary_scope == expected_scope
                and not summary.errors
                and bool(summary.overview.strip())
                and bool(summary.deep_analysis.strip())
                for summary in run.summaries
            )
            run.metrics["report_summary_inputs_valid"] = summary_inputs_valid
            report_valid = bool(
                report and report.overview.strip() and report.report_path
                and Path(report.report_path).is_file() and report.markdown.strip()
                and {r.paper_id for r in report.references} == available and available
                and summary_inputs_valid
                and not [e for e in report.errors if run.mode != "demo" or e.code != "partial_report"]
            )
            run.metrics["report_valid"] = report_valid
            run.metrics["report_reference_ids"] = (
                [reference.paper_id for reference in report.references] if report else []
            )
            self._refresh_target_coverage(run, "report")
            complete = (report_valid and run.metrics.get("fulltext_count", 0) >= run.top_k
                        and len(run.selected_papers) == run.top_k
                        and not run.metrics.get("selector_degraded")
                        and not run.metrics.get("query_degraded")
                        and all(run.metrics["source_success"].get(source, False)
                                for source in run.metrics.get("required_sources", ["arxiv", "openalex"])))
            if run.mode == "demo":
                complete = complete and len(run.summaries) == run.top_k and all(s.summary_scope == "demo_fixture" for s in run.summaries)
            else:
                complete = (complete and run.metrics.get("fulltext_summary_count", 0) == run.top_k
                            and run.metrics["llm_usage"].get("requests", 0) > 0
                            and all(run.metrics["source_requests"].get(source, 0) > 0
                                    for source in run.metrics.get("required_sources", ["arxiv", "openalex"]))
                            and not any(p.metadata.get("synthetic") or p.fulltext_quality.get("synthetic")
                                        for p in run.papers if p.paper_id in run.metrics["analysis_paper_ids"]))
            run.metrics["processing_complete"] = bool(
                report_valid and run.metrics.get("fulltext_count", 0) >= run.top_k
                and len(run.summaries) == run.top_k
                and all(s.summary_scope == ("demo_fixture" if run.mode == "demo" else "fulltext") and
                        not s.errors for s in run.summaries)
                and not run.metrics.get("selector_degraded"))
            run.metrics["online_complete"] = bool(complete and run.mode == "live" and not run.metrics["frozen_input"])
            run.status = ("demo_completed" if run.mode == "demo" else "completed") if complete else "partial" if available or run.papers else "failed"
            has_body = bool(report and report.overview.strip())
            self.store.event(run_id, "research_report", event="finish", agent="llm_research_analyst", status=run.status,
                             message=("综合报告已生成。" if report_valid else
                                      "综合报告已生成，但仍有分析缺口，已保留可用笔记。" if has_body else
                                      f"综合报告未形成可读正文，已保留 {available_count} 份可用笔记，请查看执行记录。"),
                             error_codes=[error.code for error in run.errors if error.stage == "report"])
            return self._finish(run, "report", start, before, successes=int(has_body))

    async def run_research_pipeline(self, idea: str, k: int = 5, query: str = "",
                                    papers: list[Paper] | None = None) -> PipelineResult:
        start = time.perf_counter()
        if papers is None:
            run = await self.search_papers(idea, k, query)
        else:
            run = self._new(idea, k, query)
            run.papers = [paper.model_copy(deep=True) for paper in papers]
            if len({p.paper_id for p in run.papers}) != len(run.papers):
                raise ValueError("冻结的论文输入必须包含唯一的论文 ID。")
            run.metrics.update(frozen_input=True, unique_count=len(run.papers),
                               source_success={source: False for source in self.searchers},
                               frozen_source_presence={source: any(source in p.sources for p in run.papers)
                                                       for source in self.searchers})
            run.source_counts = {source: sum(source in p.sources for p in run.papers) for source in self.searchers}
            run.status = "searched" if papers else "failed"
            self._finish(run, "search", start, _usage(self.llm), successes=len(papers))
        if run.papers:
            run = await self.select_top_k_papers(run.run_id)
            if run.selected_papers:
                run = await self.prepare_fulltexts(run.run_id)
                run = await self.summarize_selected_papers(run.run_id)
                run = await self.generate_research_report(run.run_id)
        run.timings.append(StageTiming(stage="total", duration_seconds=time.perf_counter() - start,
                                       request_count=sum(t.request_count for t in run.timings),
                                       success_count=int(run.status == "completed"), error_count=len(run.errors)))
        run.brief, run.delivery_status = build_research_brief(
            papers=run.papers or run.selected_papers,
            summaries=run.summaries,
            report=run.report,
        )
        self.store.save(run)
        return run
