import { createHash } from 'node:crypto';
import { Bridge, createOutbox } from './bridge.js';
import { errorCode, requireThat, sessionLink, sleep } from './common.js';
import { deliveryCheckpoint, quiescent } from './cockpit.js';
import { StatusDisplay } from './status-display.js';
import { replyRunId } from './reply-run.js';
import { readEventStream, WorkSignal } from './events.js';
import { inputPrompt } from './quote.js';

const visible = message => message.role === 'assistant' && !message.subtype
  && (message.content.trim() || message.attachment);
const anchor = message => !message.subtype && ['user', 'assistant'].includes(message.role)
  && (message.content.trim() || message.attachment);

// Native execution queue and a single authorized user's view of one shared conversation.
// Inbox acceptance and output delivery are independent: no per-prompt final/run ID is invented.
export class SessionBridge extends Bridge {
  work = new WorkSignal();
  wakeWork() { this.work.notify(); }
  async waitForWork(signal) {
    const ready = this.deliveryMore || this.store.jobs().some(job => job.status === 'replying'
      || (job.status === 'queued' && !this.ingressPaused));
    if (ready) await sleep(100, signal);
    else {
      await this.work.wait(30000, signal);
      await sleep(500, signal);
    }
    this.work.consume();
  }
  async observeEvents(signal) {
    let trailing;
    let failures = 0;
    const wake = event => {
      if (event.type === 'connected') { failures = 0; this.log('COCKPIT_SSE_CONNECTED'); }
      this.wakeWork();
      // A live upsert can precede its durable journal entry. Recheck once after
      // the burst rather than treating SSE text as a completed reply.
      clearTimeout(trailing);
      trailing = setTimeout(() => this.wakeWork(), 1000);
    };
    try {
      while (!signal.aborted) {
        try { await readEventStream(this.cockpit, wake, signal); }
        catch (error) {
          if (signal.aborted) return;
          this.log(`COCKPIT_SSE_FALLBACK ${errorCode(error)}`);
        }
        await sleep(Math.min(30000, 2000 * 2 ** Math.min(failures++, 4)), signal);
      }
    } finally { clearTimeout(trailing); }
  }
  needsEvidence(job) { return job.kind === 'session-output' || super.needsEvidence(job); }
  async observeStatus(signal) {
    if (!this.config.statusDisplay?.typing && !this.config.statusDisplay?.tools) return;
    await new StatusDisplay(this.config, this.store, this.weixin, this.cockpit, this.log).run(signal);
  }

  async evidence(job, signal) {
    if (job.kind !== 'session-output') return super.evidence(job, signal);
    await this.cockpit.meta(signal);
    const { messages, checkpoint } = await this.readWindow(job.outputBaseline, signal);
    const message = messages.find(item => item.id === job.outputMessageId);
    this.checkOutput(job, message, 'FINAL_EVIDENCE_CHANGED');
    job.outputBaseline = checkpoint;
    await this.cockpit.meta(signal);
    return messages;
  }

  async readWindow(checkpoint, signal) {
    requireThat(checkpoint, 'HISTORY_CHECKPOINT_REQUIRED');
    requireThat(checkpoint.version === undefined || checkpoint.version === 2, 'UNKNOWN_CHECKPOINT_VERSION');
    const messages = await this.cockpit.since(checkpoint.id, signal, checkpoint.fingerprint,
      { version: checkpoint.version, includeBaseline: true });
    const baseline = checkpoint.id === null ? undefined : messages.shift();
    return { checkpoint: checkpoint.version === 2 ? checkpoint : {
      ...deliveryCheckpoint(baseline), ...(baseline?.role === 'user' ? { userMessageId: baseline.id } : {}),
    }, messages };
  }

  checkOutput(job, message, code) {
    requireThat(message && visible(message) && message.id === job.outputMessageId, code);
    const fingerprint = deliveryCheckpoint(message).fingerprint;
    if (job.outputVersion === undefined) {
      // Old records froze only the text. Do not rebuild their outbox, replay
      // accepted pieces, or silently backfill an attachment during migration.
      requireThat(job.original === message.content && !message.attachment, code);
      job.outputVersion = 2; job.outputFingerprint = fingerprint;
      this.store.save(job);
    }
    requireThat(job.outputVersion === 2 && job.outputFingerprint === fingerprint, code);
  }

  async step(signal) {
    this.deliveryMore = false;
    this.ingressPaused = false;
    const jobs = this.store.jobs();
    const blocked = jobs.find(job => job.status === 'blocked');
    if (blocked) this.block(blocked, blocked.reason);
    const queued = jobs.find(job => job.status === 'queued' && job.kind !== 'session-output');
    if (queued) {
      if (queued.kind !== 'text') await this.processJob(queued, signal);
      else {
        const meta = await this.cockpit.meta(signal);
        this.ingressPaused = Boolean(meta.closing || meta.cancelling || meta.loading || meta.compacting);
        if (!meta.closing && !meta.cancelling && !meta.loading && !meta.compacting) {
          queued.prompt = inputPrompt(queued, this.store, this.config);
          queued.status = 'prompting'; queued.startedAt = Date.now();
          this.store.save(queued);
          try { await this.cockpit.prompt(queued.prompt, signal); }
          catch (error) {
            queued.lastError = errorCode(error);
            this.block(queued, 'PROMPT_OUTCOME_UNKNOWN');
          }
          queued.status = 'accepted';
          this.store.save(queued);
          this.log(`PROMPT_ACCEPTED ${queued.marker}`);
        }
      }
    }
    // One ingress and one egress step per tick: continuous native enqueue cannot
    // starve an already complete reply, and slow multi-part output cannot stop ingress.
    const context = jobs.findLast(job => job.kind === 'text' && job.peer === this.config.weixin.allowedPeer);
    if (!context) {
      const notice = this.store.jobs().find(job => job.status === 'replying');
      if (notice) await this.processJob(notice, signal);
      return;
    }
    const meta = await this.cockpit.meta(signal);
    if (meta.status === 'error' || meta.error) {
      const id = `session-error:${createHash('sha256')
        .update(JSON.stringify([meta.error, meta.lastActivity])).digest('hex')}`;
      if (!this.store.job(id)) this.queueOutput(id,
        `Cockpit 报告运行错误，请在网页查看：${sessionLink(this.config)}`, context, null, null);
    }
    const choice = ['ask', 'planRequest', 'elicitation'].find(key => meta[key]);
    if (choice) {
      const id = `session-choice:${this.config.cockpit.sessionId}:${choice}:${meta[choice].requestId}`;
      if (!this.store.job(id)) this.queueOutput(id,
        `Cockpit 需要你选择，请在网页处理：${sessionLink(this.config)}`, context, null, null);
    }
    // This HTTP API projects persisted SDK events, not live SSE deltas. Nonempty
    // root assistant bodies are complete messages, even while later work is running.
    const { checkpoint, messages } = await this.readWindow(this.store.get('historyCheckpoint'), signal);
    await this.cockpit.meta(signal);
    this.store.transaction(() => {
      for (const job of this.store.jobs().filter(item => item.status === 'accepted' && item.kind === 'text')) {
        const own = messages.filter(message => message.role === 'user' && message.content === job.prompt);
        requireThat(own.length <= 1, 'DUPLICATE_PROMPT_MARKER');
        if (own.length === 1) {
          // Receipt of the input in native history, not completion of the model's work.
          job.userMessageId = own[0].id; job.status = 'done'; this.store.save(job);
        } else if (quiescent(meta) && Date.now() - job.startedAt > this.config.limits.resultTimeoutMs) {
          job.status = 'blocked'; job.reason = 'PROMPT_NOT_OBSERVED';
          this.store.save(job);
        }
      }
    });
    let nextCheckpoint = checkpoint;
    for (const message of messages) {
      if (visible(message)) {
        const id = `session-output:${this.config.cockpit.sessionId}:${message.id}`;
        const existing = this.store.job(id);
        if (!existing) {
          const runId = replyRunId(this.config, this.store, messages, message.id, checkpoint,
            Boolean(this.config.statusDisplay?.tools && this.config.statusDisplay.toolFormat !== 'text'));
          this.queueOutput(id, message.content, context, message, nextCheckpoint, runId);
          this.deliveryMore = true;
          break;
        }
        this.checkOutput(existing, message, existing.status === 'replying' ? 'FINAL_EVIDENCE_CHANGED' : 'DELIVERED_OUTPUT_CHANGED');
        if (existing.status === 'replying') { this.deliveryMore = true; break; }
        requireThat(['done', 'abandoned'].includes(existing.status), 'UNRESOLVED_OUTPUT_STATE');
      }
      if (anchor(message)) nextCheckpoint = {
        ...deliveryCheckpoint(message),
        ...(message.role === 'user' ? { userMessageId: message.id }
          : nextCheckpoint.userMessageId ? { userMessageId: nextCheckpoint.userMessageId } : {}),
      };
    }
    this.store.set('historyCheckpoint', nextCheckpoint);
    const pending = this.store.jobs().find(job => job.status === 'replying');
    if (pending) await this.processJob(pending, signal);
  }

  queueOutput(id, content, context, message, checkpoint, runId) {
    const job = {
      id, marker: `view-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`,
      kind: message ? 'session-output' : 'session-notice', peer: context.peer, contextToken: context.contextToken,
      original: content, status: 'replying', receivedAt: Date.now(),
      outboxPurpose: message ? 'final' : 'notice', outbox: createOutbox(content, this.config, message?.attachment),
      ...(runId ? { runId } : {}),
      ...(message ? { outputVersion: 2, outputMessageId: message.id, outputFingerprint: deliveryCheckpoint(message).fingerprint,
        outputBaseline: checkpoint } : {}),
    };
    this.store.ingest([job], null, this.config.limits.maxQueued + 1);
  }
}
