/**
 * Personal context engine for questions about Shankar Vangaveti.
 *
 * Server-side only knowledge: a small, structured, user-provided
 * profile plus a lightweight relevance selector. The selector reads
 * the latest user turn (and, for short follow-ups, recent user turns)
 * and returns ONLY the sections relevant to the question, so the
 * model receives focused context instead of the whole profile on
 * every request. No external APIs, embeddings, or new dependencies —
 * deterministic pattern matching over intent groups, including
 * indirect phrasings ("What kind of person is he?", "Is he lazy?").
 *
 * Section texts are rendered from the structured facts below, so the
 * profile has a single source of truth. Nothing here contains
 * credentials or secrets; all facts are intentionally public
 * biographical information supplied by Shankar for this purpose.
 */

export type PersonalSectionId =
  | "identity"
  | "personality"
  | "character"
  | "education"
  | "interests"
  | "ambitions"
  | "project-shankargpt"
  | "project-revolve"
  | "project-nextbyte"
  | "instagram"
  | "accuracy";

export const PERSONAL_SECTION_ORDER: readonly PersonalSectionId[] = [
  "identity",
  "personality",
  "character",
  "education",
  "interests",
  "ambitions",
  "project-shankargpt",
  "project-revolve",
  "project-nextbyte",
  "instagram",
  "accuracy",
];

/** Structured, user-provided facts per section. */
export const PERSONAL_CONTEXT: Record<PersonalSectionId, string[]> = {
  identity: [
    "Full name: Shankar Vangaveti.",
    "From Jaggayyapeta, NTR District, Andhra Pradesh, India.",
    "B.Tech student in Computer Science and Engineering, specializing in Artificial Intelligence and Data Science.",
    "His interest in computers and technology began around 6th standard.",
    "He is a student who is still learning, experimenting, and building his skills — not an established industry professional.",
    "He is the founder and developer of ShankarGPT (tagline: \"Think beyond answers.\").",
  ],
  personality: [
    "Curious, ambitious, imaginative, unconventional, friendly, considerate, and humorous.",
    "Interested in understanding how technology works rather than only using it.",
    "Enjoys experimenting, exploring unusual ideas, and building things of his own.",
    "Learns best through practical experience and real-world applications.",
    "Can overthink and procrastinate; he sometimes jokingly calls himself weird or lazy.",
    "He has many ideas and sometimes struggles to convert them into completed projects or published work.",
  ],
  character: [
    "Iron Man / Tony Stark is a playful personality comparison representing his technological curiosity, inventive mindset, engineering and experimentation, love of building useful products, and independent ambition. Iron Man is also his Instagram profile picture.",
    "Ballaladeva from Baahubali is a playful Telugu comparison representing larger-than-life ambitions, determination, dramatic confidence, and the desire to achieve something significant.",
    "These are personality comparisons, not claims that Shankar is literally identical to these characters. The Ballaladeva comparison carries none of Ballaladeva's cruelty, tyranny, or other negative characteristics.",
  ],
  education: [
    "Pursuing B.Tech in Computer Science and Engineering with an Artificial Intelligence and Data Science specialization.",
    "Learning interests: computer science fundamentals, programming (including C), software engineering, web development, cloud computing, APIs and integrations, AI/ML, AI model capabilities and routing, application development, UI/UX design, automation, and emerging technologies.",
  ],
  interests: [
    "Exploring AI applications and tools, new technologies, software and hardware, APIs and integrations, cloud platforms, and product development.",
    "Web applications, educational technology, practical engineering projects, and technical content creation.",
    "Passionate about computers, programming, and creating useful products that people genuinely use.",
  ],
  ambitions: [
    "Become highly capable in computer science and AI.",
    "Build useful software products and grow ShankarGPT into a capable, reliable, polished AI assistant.",
    "Develop REVOLVE CODE and launch the NextByte YouTube channel to teach people about technology.",
    "Create something meaningful that people genuinely use. These are ongoing ambitions, not completed achievements.",
  ],
  "project-shankargpt": [
    "ShankarGPT is Shankar Vangaveti's personal AI assistant project; he is its founder and developer.",
    "Website: https://shankargpt.vercel.app",
    "GitHub: https://github.com/shankarvangaveti2-cloud/ShankarGPT",
    "Tagline: \"Think beyond answers.\"",
    "Built with Next.js, TypeScript, React, Tailwind CSS, and NVIDIA API integration.",
    "He invested in UI/UX, model selection and routing (Reasoning, Coding, General, Fast, and Auto modes), response streaming, performance, error handling and reliability, privacy and local-first data handling, GitHub development, and Vercel deployment.",
    "He began working on it in June; after a significant break he resumed and continued developing it.",
  ],
  "project-revolve": [
    "REVOLVE CODE is Shankar's concept for a coding education application, initially focused on C programming.",
    "Vision: offline-first learning, beginner-friendly explanations, interactive lessons and coding exercises, real-world programming examples, progress tracking, and an engaging learning experience.",
    "Preferences: local data storage, no compulsory login, no unnecessary external dependencies.",
    "Goal: make programming easier and more interesting for students. This is an ongoing concept — proposed features should not be presented as already implemented.",
  ],
  "project-nextbyte": [
    "NEXTBYTE is Shankar's planned YouTube channel for teaching computers and technology through practical demonstrations, real-world examples, and understandable tutorials.",
    "Content interests span computer science, programming, real-world AI applications, computer tricks, keyboard shortcuts, hidden software features, productivity tips, websites and applications, digital tools, and technology discoveries — deliberately not exclusively AI.",
    "He has approximately 4,578 saved Instagram reels, which he considers potential inspiration; this does not mean he has watched, studied, or recreated every reel.",
    "His creator challenge: converting saved ideas into completed, published videos consistently, rather than over-planning.",
  ],
  instagram: [
    "Instagram username: @shankarpawan8263",
    "Profile link: https://www.instagram.com/shankarpawan8263?knvt=MTByb2k5eXRmY3RuaA%3D%3D",
    "Profile picture: Iron Man.",
    "He describes himself as friendly and approachable.",
  ],
  accuracy: [
    "According to Shankar, he has completed nearly seven certificates, three of which reportedly required more than 30 hours each. Treat these as approximate, self-reported figures.",
  ],
};

export type PersonalContextMessage = { role: string; content: string };

const normalize = (text: string) =>
  text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();

// --- Intent patterns ----------------------------------------------------
// Grouped by the kind of answer the question needs. Matching is over
// normalized text with stem-like fragments, so differently worded
// questions ("What kind of person is he?", "Is he lazy?",
// "What makes him unique?") land in the same groups.

const COMPLETE_RE =
  /\b(everything|complete (profile|bio|biography|details)|full (profile|bio|biography)|all (about|the details)|tell me everything)\b/;

const CHARACTER_RE =
  /\b(iron man|tony stark|stark|ballaladeva|baahubali|bahubali)\b/;

const BROAD_PERSONALITY_RE =
  /\b(personality|kind of person|what kind|describe (him|shankar)|character|mindset|unique|different|makes him (who he is|different|unique)|who is he|about (him|shankar)|tell me about|introduce|overthink)\b/;

const TRAIT_RE =
  /\b(creative|ambitious|lazy|procrastinat|strengths?|weaknesses|motivates?|motivation|curious|friendly|humor|humour|imaginative|unconventional|considerate|intelligent|smart|weird)\b/;

const EDUCATION_RE =
  /\b(education|educational|studying|studies|degree|b\.?\s?tech|college|university|school student|student|certificates?|courses?|what does he study)\b/;

const INTERESTS_RE =
  /\b(interests?|passionate about|passion|hobbies|hobby|what does he (like|enjoy|love)|likes|enjoys exploring)\b/;

const AMBITIONS_RE =
  /\b(ambitions?|goals?|dreams?|future|want to (achieve|build|become|create|launch|develop)|wants to (achieve|build|become|create|launch|develop)|motivat|achieve|in \d+ years|biggest ambitions)\b/;

const INSTAGRAM_RE =
  /\b(instagram|insta\b|social media|profile picture|connect with|follow him)\b/;

const REVOLVE_RE = /\brevolve\s*code\b/;

const NEXTBYTE_RE =
  /\b(nextbyte|next byte|youtube|his channel|saved reels?|reels?.{0,30}(saved|collected)|4[.,]?578)\b/;

const SHANKARGPT_RE = /\bshankar\s*gpt\b/;

// "Shankar" NOT followed by "GPT" (the name, not the product).
const NAME_RE = /\b(?:shankar(?!\s*gpt)|vangaveti)\b/;

const PRONOUN_RE = /\b(he|his|him|himself)\b/;

const CREATOR_RE =
  /\b(who (made|created|built|developed|founded|owns|behind)|creator|developer|founder|made you|created you|developed you|built you)\b/;

const PERSONAL_INTENT_RE = new RegExp(
  [
    COMPLETE_RE.source,
    CHARACTER_RE.source,
    BROAD_PERSONALITY_RE.source,
    TRAIT_RE.source,
    EDUCATION_RE.source,
    INTERESTS_RE.source,
    AMBITIONS_RE.source,
    INSTAGRAM_RE.source,
  ].join("|")
);

function intentSections(text: string): Set<PersonalSectionId> {
  const found = new Set<PersonalSectionId>();

  if (CHARACTER_RE.test(text)) {
    found.add("character");
    found.add("personality");
  }
  if (BROAD_PERSONALITY_RE.test(text)) {
    found.add("personality");
    found.add("character");
  }
  if (TRAIT_RE.test(text)) {
    found.add("personality");
    // Ambition questions specifically call for goals + the
    // Ballaladeva comparison.
    if (/\bambitious\b/.test(text)) {
      found.add("character");
      found.add("ambitions");
    }
    if (/\bmotivat/.test(text)) found.add("ambitions");
  }
  if (EDUCATION_RE.test(text)) {
    found.add("education");
    found.add("accuracy");
  }
  if (INTERESTS_RE.test(text)) found.add("interests");
  if (AMBITIONS_RE.test(text)) {
    found.add("ambitions");
    if (/\bambition/.test(text)) found.add("character");
  }
  if (INSTAGRAM_RE.test(text)) found.add("instagram");
  if (REVOLVE_RE.test(text)) found.add("project-revolve");
  if (NEXTBYTE_RE.test(text)) found.add("project-nextbyte");

  const mentionsProduct = SHANKARGPT_RE.test(text);
  const creatorAsk = CREATOR_RE.test(text);
  if (mentionsProduct || creatorAsk) {
    found.add("project-shankargpt");
    if (creatorAsk) found.add("identity");
  }

  return found;
}

/**
 * Decide which personal-context sections a conversation needs.
 * Returns null when the latest user turn is not about Shankar (or a
 * follow-up to such a turn), so unrelated requests receive no
 * personal context at all.
 */
export function selectPersonalSections(
  messages: readonly PersonalContextMessage[]
): PersonalSectionId[] | null {
  const userTexts = messages
    .filter(message => message.role === "user")
    .map(message => normalize(message.content));
  if (userTexts.length === 0) return null;

  const latest = userTexts[userTexts.length - 1];

  if (COMPLETE_RE.test(latest)) {
    return [...PERSONAL_SECTION_ORDER];
  }

  const mentionsName = NAME_RE.test(latest);
  const mentionsProduct = SHANKARGPT_RE.test(latest);
  const creatorAsk = CREATOR_RE.test(latest);
  const pronounIntent = PRONOUN_RE.test(latest) && PERSONAL_INTENT_RE.test(latest);
  const projectAsk =
    REVOLVE_RE.test(latest) || NEXTBYTE_RE.test(latest) ||
    // His named character associations are about him even without a
    // name/pronoun ("Explain the Iron Man and Ballaladeva comparisons").
    CHARACTER_RE.test(latest) ||
    (INSTAGRAM_RE.test(latest) && (mentionsName || PRONOUN_RE.test(latest)));

  // "What is ShankarGPT?" and similar product-only questions get the
  // product section only — unless they also ask about the person
  // (creator/founder) or use his name separately.
  if (
    mentionsProduct &&
    !mentionsName &&
    !creatorAsk &&
    !pronounIntent
  ) {
    return ["project-shankargpt"];
  }

  const isAboutShankar =
    mentionsName || pronounIntent || creatorAsk || projectAsk;

  if (!isAboutShankar) {
    // Short follow-ups ("And his weaknesses?", "Why?") inherit the
    // subject from the most recent prior user turn about Shankar.
    const words = latest.split(" ").filter(Boolean).length;
    const looksLikeFollowUp =
      words <= 8 ||
      /^(and|also|what about|how about|why|how so)\b/.test(latest);
    if (!looksLikeFollowUp) return null;

    for (let i = userTexts.length - 2; i >= 0; i--) {
      const prior = userTexts[i];
      const priorAbout =
        NAME_RE.test(prior) ||
        CHARACTER_RE.test(prior) ||
        SHANKARGPT_RE.test(prior) ||
        REVOLVE_RE.test(prior) ||
        NEXTBYTE_RE.test(prior) ||
        (PRONOUN_RE.test(prior) && PERSONAL_INTENT_RE.test(prior));
      if (!priorAbout) continue;

      const sections = intentSections(latest);
      if (sections.size > 0) {
        return PERSONAL_SECTION_ORDER.filter(id => sections.has(id));
      }
      const priorSections = intentSections(prior);
      return PERSONAL_SECTION_ORDER.filter(id => priorSections.has(id));
    }
    return null;
  }

  const sections = intentSections(latest);

  // Bare identity questions ("Who is Shankar?", "Tell me about
  // Shankar") get identity, plus a brief personality skim when the
  // phrasing is broad rather than purely factual.
  if (sections.size === 0) {
    sections.add("identity");
    sections.add("personality");
  } else if (
    /\b(tell me about|describe|who is)\b/.test(latest) &&
    !/\b(education|instagram|project|creator|founder)\b/.test(latest)
  ) {
    sections.add("identity");
  }

  return PERSONAL_SECTION_ORDER.filter(id => sections.has(id));
}

/** Render selected sections as a single system-message text block. */
export function renderPersonalContext(
  sections: readonly PersonalSectionId[]
): string {
  const blocks = sections.map(id => {
    const title = id.replace(/-/g, " ").toUpperCase();
    const facts = PERSONAL_CONTEXT[id]
      .map(line => `- ${line}`)
      .join("\n");
    return `${title}:\n${facts}`;
  });
  return [
    "PERSONAL CONTEXT ABOUT SHANKAR VANGAVETI (relevant sections only):",
    ...blocks,
  ].join("\n\n");
}

/**
 * Full pipeline used by the chat route: messages in, personal-context
 * system text out — or null when the turn is not about Shankar.
 */
export function selectPersonalContext(
  messages: readonly PersonalContextMessage[]
): string | null {
  const sections = selectPersonalSections(messages);
  if (!sections || sections.length === 0) return null;
  return renderPersonalContext(sections);
}
