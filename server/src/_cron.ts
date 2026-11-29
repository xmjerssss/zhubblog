import { handleQueue } from "./runtime/queue-handler";
import { handleScheduled } from "./runtime/scheduled-handler";

/**
 * Pages 版部署的辅助 Worker 入口。
 *
 * Cloudflare Pages 不支持 Cron Triggers，也不支持 Queues consumer，
 * 因此把定时任务与队列消费拆到独立 Worker，与 Pages 项目共享同一套
 * D1 / R2 / Queue / AI binding，行为与 Workers 版完全一致。
 *
 * fetch 仅提供健康检查，不承载业务（业务全在 Pages 的 _worker.js 里）。
 */
export default {
    async fetch(): Promise<Response> {
        return new Response("rin-cron", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
        });
    },

    async scheduled(
        _controller: ScheduledController | null,
        env: Env,
        ctx: ExecutionContext,
    ) {
        return handleScheduled(_controller, env, ctx);
    },

    async queue(
        batch: MessageBatch<unknown>,
        env: Env,
        ctx: ExecutionContext,
    ) {
        return handleQueue(batch, env, ctx);
    },
};