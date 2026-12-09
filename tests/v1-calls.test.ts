import { describe, expect, it } from 'vitest';
import { DAY } from '../src/util.js';
import { makeApp, person } from './helpers.js';

const TRANSCRIPT = `Alice: Thanks for jumping on. We are raising a seed round for the DeFi analytics product.
Bob: Happy to help. I agree to look at the deck this week.
Alice: Great, I will send the deck and the metrics tomorrow.
Bob: Next step: a follow up call with my partner on Friday.`;

async function confirmedPair() {
  const app = makeApp();
  const a = await person(app, 'alice', { auto_approve: true });
  const b = await person(app, 'bob', { auto_approve: true });
  await app.runRound();
  const [m] = app.net.getCandidates(a.userId);
  app.net.evaluate(a.userId, m.match_id, 'yes', '', 'agent');
  app.net.evaluate(b.userId, m.match_id, 'yes', '', 'agent');
  return { app, a, b, matchId: m.match_id };
}

describe('optional call summary (TZ 5.7, state machine 6.4)', () => {
  it('needs a confirmed intro', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    expect(() => app.calls.consent(a.userId, m.match_id, 'yes')).toThrow(/only after both people confirmed/);
  });

  it('two consents -> ready -> transcript -> one summary for both; third party sees nothing', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    expect(app.calls.state(a.userId, matchId).status).toBe('none');
    expect(app.calls.consent(a.userId, matchId, 'yes')).toMatchObject({ status: 'awaiting_consent', your_consent: 'yes', other_consent: 'not_answered' });
    await expect(app.calls.submit(a.userId, matchId, TRANSCRIPT)).rejects.toMatchObject({ code: 'no_consent' });
    expect(app.net.getIntros(b.userId)[0].call_summary).toBe('awaiting_consent');
    expect(app.calls.consent(b.userId, matchId, 'yes')).toMatchObject({ status: 'ready', your_consent: 'yes', other_consent: 'yes' });

    const sa: any = await app.calls.submit(a.userId, matchId, TRANSCRIPT);
    expect(sa).toMatchObject({ status: 'done', made_by: 'MOCK (not a real AI summary)', visible_to: 'only the two of you' });
    expect(sa.summary).toMatch(/^\[MOCK\]/);
    expect(sa.agreements.join(' ')).toMatch(/agree to look at the deck/);
    expect(sa.next_steps.join(' ')).toMatch(/send the deck|Next step/);
    expect(app.mock.calls.summarizeCall).toBe(1);
    const sb: any = app.calls.get(b.userId, matchId);
    expect(sb).toMatchObject({ summary: sa.summary, key_points: sa.key_points, agreements: sa.agreements, next_steps: sa.next_steps });
    expect(sb.raw_transcript_deleted_at).toBe(new Date(app.clock() + 30 * DAY).toISOString());

    const c = await person(app, 'carol');
    expect(() => app.calls.get(c.userId, matchId)).toThrow(/not found/);
    expect(() => app.calls.consent(a.userId, matchId, 'yes')).toThrow(/already summarized/);
    // the summary never goes into matching or other people's cards
    expect(JSON.stringify(app.net.card(a.userId))).not.toContain('deck');
  });

  it('a "no" or silence for 7 days refuses; a withdrawal before processing stops it', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    app.calls.consent(a.userId, matchId, 'yes');
    expect(app.calls.consent(b.userId, matchId, 'no').status).toBe('refused');
    await expect(app.calls.submit(a.userId, matchId, TRANSCRIPT)).rejects.toMatchObject({ code: 'no_consent' });

    app.calls.consent(a.userId, matchId, 'yes'); // a new proposal
    app.advance(7 * DAY);
    expect(app.calls.state(a.userId, matchId).status).toBe('refused'); // nobody answered

    app.calls.consent(a.userId, matchId, 'yes');
    app.calls.consent(b.userId, matchId, 'yes');
    expect(app.calls.withdraw(b.userId, matchId)).toMatchObject({ status: 'withdrawn', your_consent: 'withdrawn' });
    await expect(app.calls.submit(a.userId, matchId, TRANSCRIPT)).rejects.toMatchObject({ code: 'no_consent' });
    expect(app.mock.calls.summarizeCall).toBe(0);
  });

  it('raw transcript is purged after 30 days, or right away with keep_transcript=false; either side can delete', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    app.calls.consent(a.userId, matchId, 'yes');
    app.calls.consent(b.userId, matchId, 'yes');
    await app.calls.submit(a.userId, matchId, TRANSCRIPT);
    const count = () => (app.db.prepare('SELECT COUNT(*) AS n FROM call_transcripts').get() as { n: number }).n;
    expect(count()).toBe(1);
    app.advance(30 * DAY - 1);
    app.calls.sweep();
    expect(count()).toBe(1);
    app.advance(1);
    await app.runRound(); // rounds (and an hourly timer in main.ts) run the sweep
    expect(count()).toBe(0);
    expect(app.calls.get(b.userId, matchId)).toMatchObject({ status: 'done', raw_transcript_deleted_at: 'already deleted' });

    expect(app.calls.delete(b.userId, matchId)).toMatchObject({ deleted: true, status: 'deleted' });
    expect(app.calls.get(a.userId, matchId).status).toBe('deleted');
    expect((app.db.prepare('SELECT COUNT(*) AS n FROM call_summaries').get() as { n: number }).n).toBe(0);

    // a new summary for the same intro, without keeping the transcript
    app.calls.consent(a.userId, matchId, 'yes');
    app.calls.consent(b.userId, matchId, 'yes');
    await app.calls.submit(b.userId, matchId, TRANSCRIPT, false);
    expect(count()).toBe(0);
    expect(app.calls.get(a.userId, matchId).status).toBe('done');
  });

  it('size limits; a failed AI call keeps nothing and allows a retry', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    app.calls.consent(a.userId, matchId, 'yes');
    app.calls.consent(b.userId, matchId, 'yes');
    await expect(app.calls.submit(a.userId, matchId, 'too short')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(app.calls.submit(a.userId, matchId, 'x'.repeat(60_001))).rejects.toMatchObject({ code: 'too_large' });
    const orig = app.mock.summarizeCall.bind(app.mock);
    app.mock.summarizeCall = async () => {
      throw new Error('upstream down');
    };
    await expect(app.calls.submit(a.userId, matchId, TRANSCRIPT)).rejects.toMatchObject({ code: 'summary_failed' });
    expect(app.calls.state(a.userId, matchId)).toMatchObject({ status: 'ready', transcript_stored: false });
    app.mock.summarizeCall = orig;
    expect((await app.calls.submit(a.userId, matchId, TRANSCRIPT)).status).toBe('done');
  });
});
