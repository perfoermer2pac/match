import { describe, expect, it } from 'vitest';
import { NOTE_MAX_WORDS, NOTE_MIN_WORDS } from '../src/core/network.js';
import { approvedProfile, login, makeApp, profileFor, words } from './helpers.js';

describe('profile and meeting prefs are separate', () => {
  it('set_profile does not touch prefs and set_meeting_prefs does not touch profile', async () => {
    const app = makeApp();
    const { userId } = await login(app, 'p@example.com');
    app.net.setPrefs(userId, { frequency: 'monthly', max_intros: 4, min_relevance: 90, auto_approve: true });
    approvedProfile(app, userId, profileFor('alice'));
    let prefs = app.net.getPrefs(userId);
    expect(prefs).toMatchObject({ frequency: 'monthly', max_intros: 4, min_relevance: 90, auto_approve: true, paused: false });

    app.net.setPrefs(userId, { paused: true }); // partial update
    prefs = app.net.getPrefs(userId);
    expect(prefs).toMatchObject({ frequency: 'monthly', max_intros: 4, paused: true });
    expect(app.net.getProfile(userId)!.offers).toEqual(['defi growth traffic']);
    expect(app.net.getProfile(userId)!.social_links).toEqual([{ network: 'x', handle_or_url: '@alice' }]);
  });

  it('validates profile fields', async () => {
    const app = makeApp();
    const { userId } = await login(app, 'v@example.com');
    const p = profileFor('alice');
    expect(() => app.net.setProfile(userId, { ...p, offers: [] })).toThrow();
    expect(() => app.net.setProfile(userId, { ...p, seeks: ['a', 'b', 'c', 'd'] })).toThrow();
    expect(() => app.net.setProfile(userId, { ...p, timezone: 'Mars/Base' })).toThrow();
    expect(() => app.net.setPrefs(userId, { min_relevance: 1.5 })).toThrow();
    expect(() => app.net.setPrefs(userId, { min_relevance: 0.6 })).toThrow(/integer 0-100/);
    expect(() => app.net.setPrefs(userId, { min_relevance: 101 })).toThrow();
    expect(() => app.net.setPrefs(userId, { frequency: 'hourly' })).toThrow();
    expect(() => app.net.setContacts(userId, {})).toThrow();
  });
});

describe('agent note', () => {
  it(`enforces ${NOTE_MIN_WORDS}-${NOTE_MAX_WORDS} words and is invisible until approved`, async () => {
    const app = makeApp();
    const { userId } = await login(app, 'n@example.com');
    approvedProfile(app, userId, profileFor('alice'));
    expect(() => app.net.proposeNote(userId, words(29))).toThrow(/30-70 words, got 29/);
    expect(() => app.net.proposeNote(userId, words(71))).toThrow(/got 71/);

    const first = app.net.proposeNote(userId, words(30));
    expect(first.status).toBe('pending');
    expect(app.net.card(userId)!.agent_note).toBeNull();
    expect(app.net.getNotes(userId).pending!.note_id).toBe(first.note_id);

    // a newer proposal supersedes the old pending one
    const second = app.net.proposeNote(userId, `Loves bouldering ${words(40)}`);
    expect(() => app.net.decideNote(userId, first.note_id, true)).toThrow(/superseded/);

    app.net.decideNote(userId, second.note_id, false);
    expect(app.net.card(userId)!.agent_note).toBeNull();

    const third = app.net.proposeNote(userId, words(70));
    app.net.decideNote(userId, third.note_id, true);
    expect(app.net.card(userId)!.agent_note).toBe(words(70));
    expect(app.net.getNotes(userId)).toMatchObject({ approved: { note_id: third.note_id }, pending: null });

    // another user's note id cannot be approved
    const other = await login(app, 'm@example.com');
    const theirs = app.net.proposeNote(other.userId, words(35));
    expect(() => app.net.decideNote(userId, theirs.note_id, true)).toThrow(/not found/);
  });
});
