import { createContext } from "react";

/**
 * True for a thread shown as a side chat in its parent's panel; its global shortcuts and listeners stand down. A thread pop-out is in the
 * front of its own window, so it is not one: its listeners go on that window.
 */
export const BackgroundThreadContext = createContext(false);
