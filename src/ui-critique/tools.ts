import { DIRECTION_SCHEMA, REVIEW_SCHEMA } from "./contract.js";
import { VIEWPORTS } from "./driver.js";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
}

const record = {
  type: "boolean",
  description: "Record the transition and return its frames and measured duration",
};
const tool = (
  name: string,
  description: string,
  properties: Record<string, object> = {},
  required: readonly string[] = [],
): ToolDefinition => ({
  name,
  description,
  parameters: { type: "object", properties, required, additionalProperties: false },
});
const text = (description: string): object => ({ type: "string", description });
const number = (description: string): object => ({ type: "number", description });

export const KEY_NAMES = [
  "enter",
  "tab",
  "shift+tab",
  "escape",
  "backspace",
  "space",
  "up",
  "down",
  "left",
  "right",
] as const;

const DEVICE_TOOLS: readonly ToolDefinition[] = [
  tool("look", "Capture the current screen: a screenshot, its capture ID and the elements on it."),
  tool("zoom", "View part of the latest capture at full resolution to judge detail.", {
    ref: text("Element ref to zoom to, such as e12"),
    x: number("Left edge, if you give no ref"),
    y: number("Top edge"),
    width: number("Width"),
    height: number("Height"),
  }),
  tool("tap", "Tap or click an element, then capture the result.", {
    ref: text("Element ref from the latest capture, such as e12"),
    x: number("Horizontal position, only when no element covers the spot"),
    y: number("Vertical position"),
    hold_ms: number("Press and hold for this long"),
    record,
  }),
  tool(
    "type_text",
    "Type into the focused field, then capture. Tap the field first.",
    { text: text("Text to type") },
    ["text"],
  ),
  tool(
    "press_key",
    "Press a key, then capture. Use tab and shift+tab to check focus order.",
    { key: { type: "string", enum: KEY_NAMES }, record },
    ["key"],
  ),
  tool(
    "scroll",
    "Reveal more content in a direction, then capture.",
    {
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      ref: text("Scroll inside this element"),
    },
    ["direction"],
  ),
  tool(
    "swipe",
    "Drag from one point to another, then capture.",
    {
      from_x: number("Start x"),
      from_y: number("Start y"),
      to_x: number("End x"),
      to_y: number("End y"),
      duration_ms: number("50 to 3000, default 300. Short is a flick."),
      record,
    },
    ["from_x", "from_y", "to_x", "to_y"],
  ),
  tool("go_back", "Use the platform's Back action, then capture.", { record }),
  tool(
    "relaunch",
    "Restart the app from its launch screen, then capture. Its data is kept, and so is a situation that you opened.",
  ),
  tool(
    "open_situation",
    "Start the app afresh for a situation listed in your instructions, then capture.",
    { id: text("Situation ID, such as s2, or normal for an ordinary start") },
    ["id"],
  ),
  tool(
    "use_device",
    "Switch to the other device when this review covers two, then capture it. Each device keeps its state.",
    { device: text("Device ID from your instructions") },
    ["device"],
  ),
  tool("set_environment", "Change how the device presents the app, then capture.", {
    appearance: { type: "string", enum: ["light", "dark"] },
    text_scale: { type: "number", enum: [1, 1.3, 2] },
    viewport: { type: "string", enum: [...VIEWPORTS, "default"] },
    reduced_motion: { type: "boolean" },
  }),
  tool(
    "read_material",
    "Read a project document, reference image or live log listed in your instructions.",
    { name: text("Listed name") },
    ["name"],
  ),
];

export const REVIEWER_TOOLS: readonly ToolDefinition[] = [
  ...DEVICE_TOOLS,
  {
    name: "submit",
    description: "Submit your finished review. If it is refused, fix what the reply names.",
    parameters: REVIEW_SCHEMA,
  },
];

export const DIRECTOR_TOOLS: readonly ToolDefinition[] = [
  ...DEVICE_TOOLS,
  tool("view_evidence", "View a capture that a reviewer cited.", { id: text("Capture ID") }, [
    "id",
  ]),
  {
    name: "submit",
    description: "Submit the final decision. If it is refused, fix what the reply names.",
    parameters: DIRECTION_SCHEMA,
  },
];

export type CritiqueRole = "reviewer" | "director";

export function critiqueTools(role: CritiqueRole): readonly ToolDefinition[] {
  return role === "director" ? DIRECTOR_TOOLS : REVIEWER_TOOLS;
}
