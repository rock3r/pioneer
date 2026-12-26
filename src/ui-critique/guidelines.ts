import type { UiPlatform } from "./driver.js";

export interface Guideline {
  readonly id: string;
  readonly rule: string;
  readonly source: string;
}

export interface PlatformGuide {
  readonly name: string;
  /** Smallest comfortable target used to flag reported bounds, in logical units. */
  readonly targetSize: number;
  readonly guidelines: readonly Guideline[];
}

const HIG = "https://developer.apple.com/design/human-interface-guidelines";
const M3 = "https://m3.material.io";
const FLUENT = "https://learn.microsoft.com/en-us/windows/apps";
const GNOME = "https://developer.gnome.org/hig";
const KDE = "https://develop.kde.org/hig";
const EMIL =
  "https://github.com/emilkowalski/skills/blob/main/skills/review-animations/STANDARDS.md";
const IMPECCABLE = "https://impeccable.style";
const WCAG = "https://www.w3.org/TR/WCAG22";

const rule = (id: string, source: string, text: string): Guideline => ({ id, source, rule: text });

/** Craft rules for every platform. Platform conventions win where the two disagree. */
export const CRAFT_GUIDELINES: readonly Guideline[] = [
  rule(
    "slop.explaining",
    `${HIG}/writing`,
    "Text earns its place. Flag copy that narrates the interface, restates a heading or label, explains a control that should explain itself, or reassures without informing.",
  ),
  rule(
    "slop.labour",
    `${GNOME}/principles.html`,
    "The app does the work it can do. Flag steps, settings, confirmations and data entry that a sensible default, detection, memory or undo would remove.",
  ),
  rule(
    "slop.generic",
    IMPECCABLE,
    "The design belongs to this product. Flag identical icon-heading-text cards, cards inside cards, hero metrics, eyebrow labels, gradient text, decorative glass, colored side stripes and emoji used as icons, unless the product gives a reason for them.",
  ),
  rule(
    "slop.overfit",
    `${HIG}/layout`,
    "The design holds for other people, content and sizes. Flag layouts tuned to one device, one name length, one locale, one amount of data or one user's habits.",
  ),
  rule(
    "craft.hierarchy",
    `${HIG}/layout`,
    "Each screen has one obvious focus. Size, weight, color and space rank the rest, and grouping follows meaning.",
  ),
  rule(
    "craft.rhythm",
    IMPECCABLE,
    "Spacing, radii, type sizes and icon weights come from a small consistent set. Related items sit closer together than unrelated ones. Edges and baselines align.",
  ),
  rule(
    "craft.color",
    IMPECCABLE,
    "Color carries meaning and stays restrained. Dark appearance is designed, not inverted.",
  ),
  rule(
    "craft.states",
    IMPECCABLE,
    "Empty, loading, error, disabled, pressed, focused and long-content states look designed and say what to do next.",
  ),
  rule(
    "motion.purpose",
    EMIL,
    "Motion explains a change, gives feedback or keeps spatial context. The more often an action happens, the less it animates. Keyboard-initiated actions do not animate.",
  ),
  rule(
    "motion.timing",
    EMIL,
    "Most interface transitions finish within 300 ms; large sheets and drawers can take up to 500 ms. Entrances start fast and settle. Nothing grows from zero size, and popovers grow from their trigger.",
  ),
  rule(
    "motion.interruptible",
    EMIL,
    "People can act during an animation and reverse it midway. Reduced motion keeps the meaning and removes the travel.",
  ),
  rule(
    "access.contrast",
    `${WCAG}/#contrast-minimum`,
    "Body text has at least 4.5:1 contrast. Large text, icons and control boundaries have at least 3:1. Color is never the only signal.",
  ),
  rule(
    "access.scaling",
    `${WCAG}/#resize-text`,
    "At 200% text, nothing is clipped, overlapped or unreachable.",
  ),
  rule(
    "access.names",
    `${WCAG}/#name-role-value`,
    "Every control has a name, role and state that make sense without seeing the screen.",
  ),
  rule(
    "access.keyboard",
    `${WCAG}/#focus-visible`,
    "Where a keyboard is available, everything works with it, focus is always visible and its order follows the layout.",
  ),
];

const GUIDES: Readonly<Record<UiPlatform, PlatformGuide>> = {
  android: {
    name: "Android with Material 3 Expressive",
    targetSize: 48,
    guidelines: [
      rule(
        "android.targets",
        "https://developer.android.com/develop/ui/compose/accessibility/api-defaults",
        "Touch targets are at least 48×48 dp, even when the visible part is smaller.",
      ),
      rule(
        "android.back",
        "https://developer.android.com/guide/navigation/custom-back/predictive-back-gesture",
        "System Back always does the expected thing, previews its destination where supported and never traps the user.",
      ),
      rule(
        "android.insets",
        "https://developer.android.com/design/ui/mobile/guides/foundations/system-bars",
        "Content draws edge to edge. Controls stay clear of system bars, cutouts and the on-screen keyboard.",
      ),
      rule(
        "android.adaptive",
        "https://developer.android.com/design/ui/mobile/guides/layout-and-content/adapt-layout",
        "Navigation and panes change with window size: a bar when compact, a rail when wider, and list-detail or supporting panes where they help. A stretched phone layout is a defect.",
      ),
      rule(
        "android.hierarchy",
        `${M3}/foundations/usability/applying-m-3-expressive`,
        "Expressive size, shape, color and containment point at the most important action. Used everywhere, they point at nothing.",
      ),
      rule(
        "android.motion",
        `${M3}/styles/motion/overview/how-it-works`,
        "Motion uses the Material motion scheme: spatial springs for position, size and shape, and effects springs for color and opacity.",
      ),
      rule(
        "android.components",
        `${M3}/components/button-groups`,
        "Current Material components and color roles are used as intended. Connected button groups replace segmented buttons. iOS-style controls look foreign.",
      ),
    ],
  },
  ios: {
    name: "iOS and iPadOS with the Human Interface Guidelines",
    targetSize: 44,
    guidelines: [
      rule(
        "ios.targets",
        `${HIG}/accessibility`,
        "Controls are 44×44 pt by default and never below 28×28 pt. Controls without a visible edge need more space around them.",
      ),
      rule(
        "ios.navigation",
        `${HIG}/tab-bars`,
        "Tab bars navigate between sections and never perform actions. Pushed screens keep the edge-swipe back gesture.",
      ),
      rule(
        "ios.modality",
        `${HIG}/modality`,
        "Modal views are rare, short and focused, with an obvious way out. They ask before discarding work.",
      ),
      rule(
        "ios.type",
        `${HIG}/accessibility`,
        "Text follows Dynamic Type. Body is 17 pt by default and nothing is below 11 pt. Rows grow and stack at large sizes instead of truncating.",
      ),
      rule(
        "ios.materials",
        `${HIG}/materials`,
        "Liquid Glass belongs to controls and navigation above the content, sparingly. It does not belong in the content layer.",
      ),
      rule(
        "ios.onboarding",
        `${HIG}/onboarding`,
        "People reach the app's value first. Setup, tours, permission requests and rating prompts wait until they are needed.",
      ),
      rule(
        "ios.reach",
        `${HIG}/designing-for-ios`,
        "Frequent actions sit in the middle or lower part of the screen. Each screen shows few controls and keeps the rest one step away.",
      ),
    ],
  },
  web: {
    name: "the web",
    targetSize: 24,
    guidelines: [
      rule(
        "web.targets",
        `${WCAG}/#target-size-minimum`,
        "Targets are at least 24×24 CSS px or have equivalent spacing. Touch layouts use about 44 px.",
      ),
      rule(
        "web.reflow",
        `${WCAG}/#reflow`,
        "Pages reflow without sideways scrolling, from narrow phones to wide desktops and at high zoom.",
      ),
      rule(
        "web.native",
        IMPECCABLE,
        "Links are links and buttons are buttons. Back, deep links, selection, autofill and paste keep working.",
      ),
      rule(
        "web.stability",
        "https://web.dev/articles/cls",
        "Content does not jump while the page loads or updates.",
      ),
      rule(
        "web.measure",
        IMPECCABLE,
        "Running text keeps a comfortable measure of about 65 to 75 characters at every width.",
      ),
      rule(
        "web.input",
        EMIL,
        "Hover effects appear only for pointers that hover. Nothing essential depends on hover.",
      ),
    ],
  },
  macos: {
    name: "macOS with the Human Interface Guidelines",
    targetSize: 20,
    guidelines: [
      rule(
        "macos.commands",
        `${HIG}/the-menu-bar`,
        "Every command is in the menu bar, with standard shortcuts where they exist.",
      ),
      rule(
        "macos.density",
        `${HIG}/designing-for-macos`,
        "Large displays show more content with fewer nested levels and less modality, at a comfortable density. A stretched phone layout is a defect.",
      ),
      rule(
        "macos.windows",
        `${HIG}/designing-for-macos`,
        "Windows resize, move, hide and go full screen gracefully. Inactive windows look inactive.",
      ),
      rule(
        "macos.controls",
        `${HIG}/accessibility`,
        "Controls are 28×28 pt by default and never below 20×20 pt. Body text is 13 pt by default and nothing is below 10 pt.",
      ),
      rule(
        "macos.pointer",
        `${HIG}/designing-for-macos`,
        "Pointer precision is used well: hover, secondary click, drag and drop, multiple selection and keyboard focus behave as Mac users expect.",
      ),
    ],
  },
  windows: {
    name: "Windows with Fluent",
    targetSize: 24,
    guidelines: [
      rule(
        "windows.targets",
        `${FLUENT}/develop/input/guidelines-for-targeting`,
        "Controls that people touch offer about 40×40 epx. Risky or frequent ones get more space.",
      ),
      rule(
        "windows.type",
        `${FLUENT}/design/signature-experiences/typography`,
        "Interface text uses sentence case and the Windows type ramp, no smaller than 12 px regular or 14 px semibold.",
      ),
      rule(
        "windows.geometry",
        `${FLUENT}/design/signature-experiences/geometry`,
        "Windows, flyouts and dialogs have 8 px corners. In-page controls have 4 px corners.",
      ),
      rule(
        "windows.spacing",
        `${FLUENT}/design/basics/content-basics`,
        "Spacing is regular: 8 epx between buttons, 12 epx between content areas and 16 epx from a surface edge to its text.",
      ),
      rule(
        "windows.input",
        `${FLUENT}/design/`,
        "Keyboard, mouse, touch and pen all work. High contrast themes and text scaling keep the app usable.",
      ),
    ],
  },
  gnome: {
    name: "GNOME",
    targetSize: 24,
    guidelines: [
      rule(
        "gnome.simple",
        `${GNOME}/principles.html`,
        "The app does one thing well. Frequent actions are close at hand and the rest is disclosed progressively.",
      ),
      rule(
        "gnome.adaptive",
        `${GNOME}/guidelines/adaptive.html`,
        "The app works at 1024×600, and down to 360×294 if it suits phones. Wide windows limit content width.",
      ),
      rule(
        "gnome.headerbar",
        `${GNOME}/patterns/containers/header-bars.html`,
        "The header bar holds the window's main actions, title and menus, and nothing crowds it.",
      ),
      rule(
        "gnome.undo",
        `${GNOME}/principles.html`,
        "Destructive actions can be undone instead of asking for confirmation.",
      ),
      rule(
        "gnome.writing",
        `${GNOME}/guidelines/writing-style.html`,
        "Labels use the fewest words that stay clear, in a neutral tone, without system jargon.",
      ),
    ],
  },
  kde: {
    name: "KDE Plasma",
    targetSize: 24,
    guidelines: [
      rule(
        "kde.simple",
        `${KDE}/simple_by_default/`,
        "The default view serves a newcomer and shows something to act on at first launch. A first-run wizard exists only for mandatory setup.",
      ),
      rule(
        "kde.powerful",
        `${KDE}/powerful_when_needed/`,
        "Advanced features are available when needed and stay out of the way until then.",
      ),
      rule(
        "kde.empty",
        `${KDE}/simple_by_default/`,
        "Empty views explain themselves briefly and offer the next action.",
      ),
      rule(
        "kde.labels",
        `${KDE}/text_and_labels/`,
        "Labels and icons are familiar, consistent and specific to the action.",
      ),
    ],
  },
};

export function platformGuide(platform: UiPlatform): PlatformGuide {
  return GUIDES[platform];
}

export function guidelineIds(platforms: readonly UiPlatform[]): ReadonlySet<string> {
  return new Set(
    [...CRAFT_GUIDELINES, ...platforms.flatMap((platform) => [...GUIDES[platform].guidelines])].map(
      ({ id }) => id,
    ),
  );
}

export function renderGuidelines(platforms: readonly UiPlatform[]): string {
  const render = (guidelines: readonly Guideline[]): string =>
    guidelines.map(({ id, rule: text }) => `- ${id}: ${text}`).join("\n");
  return [
    ...platforms.flatMap((platform) => [
      `Conventions for ${GUIDES[platform].name}:`,
      render(GUIDES[platform].guidelines),
      "",
    ]),
    "Craft on every platform:",
    render(CRAFT_GUIDELINES),
  ].join("\n");
}
