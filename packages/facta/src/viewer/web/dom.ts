/*
 * The only way the page makes elements. Memory text is untrusted, so it goes in as text:
 * strings become text nodes and nothing here parses markup.
 */

export interface Props {
  readonly text?: string;
  readonly class?: string;
  /** Names come from this code, never from data. */
  readonly attrs?: Readonly<Record<string, string>>;
  readonly onClick?: () => void;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  children: readonly (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.text !== undefined) node.textContent = props.text;
  if (props.class !== undefined) node.className = props.class;
  for (const [name, value] of Object.entries(props.attrs ?? {})) node.setAttribute(name, value);
  if (props.onClick !== undefined) node.addEventListener("click", props.onClick);
  node.append(...children);
  return node;
}

export const button = (label: string, onClick: () => void, attrs: Record<string, string> = {}): HTMLButtonElement =>
  el("button", { text: label, onClick, attrs: { type: "button", ...attrs } });
