import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createSidebarListMotion } from "~/components/Sidebar.motion";

let list: HTMLUListElement;
let motion: ReturnType<typeof createSidebarListMotion>;
const start = (settleMs?: number) => {
  motion = createSidebarListMotion(list, settleMs === undefined ? {} : { settleMs });
  motion.update(false);
};
beforeEach(() => {
  list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0";
  document.body.append(list);
});
afterEach(() => {
  motion.dispose();
  list.remove();
  vi.restoreAllMocks();
});

function row(id: string, section = "active") {
  const item = document.createElement("li");
  item.dataset.threadItem = id;
  item.dataset.sidebarSection = section;
  item.style.height = "40px";
  return item;
}
/** What an extension that wraps `Tokens.SidebarRow` leaves in the list. */
function wrapped(item: HTMLElement) {
  const wrapper = document.createElement("div");
  wrapper.append(item);
  return wrapper;
}
const moving = () => list.getAnimations({ subtree: true });

it("does not fade rows that an extension only wrapped", () => {
  list.append(row("a"), row("b"));
  start();
  list.replaceChildren(wrapped(row("a")), wrapped(row("b")));
  motion.update(true);
  expect(moving()).toEqual([]);
  expect(list.children).toHaveLength(2);
});

it("animates the row inside its wrapper", () => {
  list.append(wrapped(row("a")));
  start();
  const added = row("b");
  list.prepend(wrapped(added));
  motion.update(true);
  expect(moving().map(({ effect }) => (effect as KeyframeEffect).target)).toContain(added);
});

it("shows the first rows at once, however late they arrive, and later ones with motion", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  start(400);
  now.mockReturnValue(5_000);
  list.append(row("a"));
  motion.update(true);
  now.mockReturnValue(5_300);
  list.append(row("b"));
  motion.update(true);
  expect(moving()).toEqual([]);
  now.mockReturnValue(5_401);
  list.append(row("c"));
  motion.update(true);
  expect(moving()).toHaveLength(1);
});
