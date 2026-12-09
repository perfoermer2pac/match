import { z } from 'zod';

const shortText = (max: number) => z.string().trim().min(1).max(max);

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const profileShape = {
  name: shortText(80).describe('Name the person wants to be introduced by. Shown only after both sides confirm.'),
  role: shortText(120).describe('What the person does, e.g. "Founder of a DeFi analytics startup".'),
  company: z.string().trim().max(120).optional().describe('Company or project. Shown on the anonymous candidate card and used by the AI matcher.'),
  offers: z.array(shortText(200)).min(1).max(3).describe('"What I can give": 1-3 items.'),
  seeks: z.array(shortText(200)).min(1).max(3).describe('"What I am looking for": 1-3 items.'),
  topics: z.array(shortText(40)).max(10).default([]).describe('Topics and interests, hobbies welcome.'),
  language: shortText(40).describe('Language(s) for meetings, e.g. "ru" or "en".'),
  timezone: z.string().trim().refine(isValidTimezone, 'Unknown IANA timezone').describe('IANA timezone, e.g. "Asia/Yerevan".'),
  social_links: z
    .array(z.object({ network: shortText(30), handle_or_url: shortText(200) }))
    .max(8)
    .default([])
    .describe('Social profiles. Listed as provided, NOT verified.'),
  past_jobs: z.array(shortText(120)).max(10).default([]).describe('Optional past jobs / projects.'),
  exclusions: z
    .array(shortText(120))
    .max(10)
    .default([])
    .describe('Who NOT to match with, e.g. "recruiters", "Acme Corp". Matched against role and company.'),
  hide_company: z
    .boolean()
    .default(false)
    .describe('Hide company on the anonymous card until both people confirm the intro (the AI matcher still uses it).'),
  hide_past_jobs: z
    .boolean()
    .default(false)
    .describe('Hide past jobs on the anonymous card until both people confirm the intro (the AI matcher still uses it).'),
};
export const profileSchema = z.object(profileShape);
export type ProfileInput = z.infer<typeof profileSchema>;

export const contactsShape = {
  email: z.string().trim().max(200).optional(),
  telegram: z.string().trim().max(100).optional(),
  x: z.string().trim().max(100).optional(),
  linkedin: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(40).optional(),
  other: z.string().trim().max(300).optional(),
};
export const contactsSchema = z
  .object(contactsShape)
  .refine((c) => Object.values(c).some((v) => v), 'Share at least one contact');
export type ContactsInput = z.infer<typeof contactsSchema>;

/** How often the person wants NEW proposals. The person chooses; the default is weekly. */
export const FREQUENCIES = ['daily', 'weekly', 'every_2_weeks', 'monthly', 'only_strong'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const DEFAULT_FREQUENCY: Frequency = 'weekly';
/** Length of the period in days: new proposals come at most once per period, `max_intros` is the cap per period. only_strong has no schedule (any round) and counts 30 days for the cap. */
export const FREQUENCY_DAYS: Record<Frequency, number> = { daily: 1, weekly: 7, every_2_weeks: 14, monthly: 30, only_strong: 30 };

export const meetingPrefsShape = {
  frequency: z
    .enum(FREQUENCIES)
    .optional()
    .describe('How often the person wants new proposals: daily | weekly (default) | every_2_weeks | monthly | only_strong (only very strong matches, any time). Ask the human; do not pick for them silently.'),
  max_intros: z.number().int().min(1).max(20).optional().describe('Max intros per period (the period is the chosen frequency: 1 day, 7, 14 or 30 days).'),
  min_relevance: z
    .number()
    .refine((v) => Number.isInteger(v), 'min_relevance is now an integer 0-100 (e.g. 60, not 0.6)')
    .pipe(z.number().min(0).max(100))
    .optional()
    .describe('Strictness 0-100 (integer). A match is proposed only if the AI score is at or above this for BOTH people. 90 = few, very relevant contacts. Default 60.'),
  notify_email: z.boolean().optional().describe('Email the person when a new mutual intro is waiting (default true). The email has no details about the other person.'),
  auto_approve: z
    .boolean()
    .optional()
    .describe(
      'Opt-in, default false. Turn on ONLY when the human explicitly asks. When true, the agent may decide candidates itself (evaluate with decided_by="agent") and intros are confirmed on the human\'s behalf automatically.',
    ),
  paused: z.boolean().optional().describe('Pause or resume matching.'),
};
export const meetingPrefsSchema = z.object(meetingPrefsShape);
export type MeetingPrefsInput = z.infer<typeof meetingPrefsSchema>;

export const yesNo = z.enum(['yes', 'no']);
export const decidedBy = z
  .enum(['human', 'agent'])
  .default('human')
  .describe('Who made this decision. "agent" is allowed only when the person turned auto_approve on.');
export const RATINGS = ['useful', 'not_useful', 'no_show'] as const;
