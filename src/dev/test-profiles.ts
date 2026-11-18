// TEST profiles for demos and screenshots. Not real people.

export interface TestProfile {
  name: string;
  role: string;
  company: string;
  offers: string[];
  seeks: string[];
  topics: string[];
  language: string;
  timezone: string;
  past_jobs: string[];
  note: string;
}

export const TEST_PROFILES: TestProfile[] = [
  {
    name: 'TEST Anna', role: 'Founder of a DeFi analytics startup', company: 'TEST Chainlens',
    offers: ['On-chain analytics and dashboards for funds', 'Intros to DeFi protocol teams'],
    seeks: ['First B2B customers among crypto funds', 'Growth marketer who knows crypto X/Twitter'],
    topics: ['defi', 'analytics', 'bouldering'], language: 'en', timezone: 'Europe/Berlin', past_jobs: ['Quant at a market maker'],
    note: 'Anna spent five years as a quant before going all-in on DeFi data. She boulders three times a week, reads sci-fi on flights and gets genuinely excited about clean data pipelines. Prefers short calls with a clear agenda and hates vague pitches.',
  },
  {
    name: 'TEST Marco', role: 'Growth marketer for crypto projects on X', company: 'TEST Loudnode',
    offers: ['Growth on X/Twitter for crypto products', 'Network of crypto fund partners'],
    seeks: ['Data-driven crypto products to promote', 'Analytics for marketing case studies'],
    topics: ['crypto', 'marketing', 'bouldering'], language: 'en', timezone: 'Europe/Lisbon', past_jobs: ['Head of growth at a wallet app'],
    note: 'Marco grew a wallet app from zero to a large X audience and now runs a small growth studio. He climbs on weekends, makes his own coffee roasts and loves debating attribution models. Friendly, fast, a bit of a perfectionist about copy.',
  },
  {
    name: 'TEST Priya', role: 'Partner at an early-stage crypto fund', company: 'TEST Northstar Ventures',
    offers: ['Pre-seed and seed investment in crypto infrastructure', 'Portfolio intros and fundraising advice'],
    seeks: ['Strong technical founders in DeFi infrastructure', 'Better on-chain data for due diligence'],
    topics: ['venture', 'defi', 'running'], language: 'en', timezone: 'Europe/London', past_jobs: ['Engineer at a payments company'],
    note: 'Priya was a payments engineer before moving to venture, so she reads code during diligence. Marathon runner, amateur jazz pianist, mother of two. She likes founders who show numbers early and is allergic to buzzword decks.',
  },
  {
    name: 'TEST Lena', role: 'Owner of an e-commerce brand of handmade ceramics', company: 'TEST Clayform',
    offers: ['Experience scaling a DTC brand on Instagram', 'Supplier contacts in Portugal'],
    seeks: ['Help with paid ads on Meta', 'A logistics partner for EU shipping'],
    topics: ['ecommerce', 'ceramics', 'yoga'], language: 'en', timezone: 'Europe/Lisbon', past_jobs: ['Brand manager at a cosmetics company'],
    note: 'Lena turned a pottery hobby into a brand that ships across Europe. She teaches a weekend wheel-throwing class, practices yoga daily and collects vintage Portuguese tiles. Warm, practical, wants concrete advice rather than theory.',
  },
  {
    name: 'TEST Omar', role: 'Performance marketing consultant for DTC brands', company: 'TEST Adlift',
    offers: ['Meta and TikTok paid ads setup and audits', 'Creative testing frameworks'],
    seeks: ['DTC brands with real products to scale', 'Fintech clients for paid acquisition'],
    topics: ['ecommerce', 'ads', 'football'], language: 'en', timezone: 'Europe/Madrid', past_jobs: ['Paid social lead at an agency'],
    note: 'Omar ran paid social at an agency for six years before going independent. He plays five-a-side football twice a week, follows La Liga obsessively and cooks huge family dinners on Sundays. Direct, numbers-first, honest when a product is not ready for ads.',
  },
  {
    name: 'TEST Ivan', role: 'Backend engineer looking to join an early fintech startup', company: 'TEST (between jobs)',
    offers: ['Backend and payments engineering in Go and Postgres', 'Code reviews and architecture help'],
    seeks: ['Early-stage fintech or crypto startup hiring engineers', 'A technical co-founder role'],
    topics: ['fintech', 'golang', 'chess'], language: 'ru', timezone: 'Asia/Yerevan', past_jobs: ['Senior engineer at a neobank'],
    note: 'Ivan built core payment flows at a neobank and wants to be early at something new. Plays blitz chess online every evening, hikes in the Armenian mountains and is learning to sail. Calm, thorough, asks a lot of questions before committing.',
  },
];

/** Extra TEST profiles to show other states in the admin panel. */
export const EXTRA_TEST_PROFILES: (TestProfile & { state: 'paused' | 'pending_note' | 'auto_approve' })[] = [
  {
    state: 'auto_approve',
    name: 'TEST Sofia', role: 'Head of partnerships at a crypto payments startup', company: 'TEST Paylane',
    offers: ['Partnerships with crypto exchanges and wallets', 'Intros to fintech compliance experts'],
    seeks: ['Growth marketers for a crypto payments launch', 'DeFi teams interested in payment integrations'],
    topics: ['payments', 'crypto', 'tennis'], language: 'en', timezone: 'Europe/Warsaw', past_jobs: ['BD at a card issuer'],
    note: 'Sofia closed partnership deals at a card issuer and now connects crypto with everyday payments. She plays tennis every Thursday, speaks four languages and runs a small newsletter about payments in emerging markets. Energetic, organised and quick to follow up.',
  },
  {
    state: 'pending_note',
    name: 'TEST Daniel', role: 'Solo founder of an AI writing tool for e-commerce', company: 'TEST Copyleaf',
    offers: ['AI product descriptions for online stores', 'Experience launching on Product Hunt'],
    seeks: ['E-commerce brands to pilot the tool', 'Advice on paid acquisition for SaaS'],
    topics: ['ai', 'ecommerce', 'cycling'], language: 'en', timezone: 'Europe/Amsterdam', past_jobs: ['Product manager at a marketplace'],
    note: 'Daniel shipped search features at a large marketplace and left to build his own AI tool. He cycles long distances on weekends, brews kombucha and keeps a public build log. Curious, humble and happy to trade feedback on early products.',
  },
  {
    state: 'paused',
    name: 'TEST Kenji', role: 'Smart contract auditor', company: 'TEST Safehash',
    offers: ['Smart contract security reviews', 'Threat modelling for DeFi protocols'],
    seeks: ['DeFi teams preparing a launch', 'Other auditors to share findings with'],
    topics: ['security', 'defi', 'photography'], language: 'en', timezone: 'Asia/Tokyo', past_jobs: ['Security engineer at an exchange'],
    note: 'Kenji audited contracts for an exchange before going independent. He shoots film photography, collects mechanical keyboards and is the person friends call when something looks off in a contract. Precise, calm and very direct about risks.',
  },
];
