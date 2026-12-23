// The text being worked on, kept in this browser so that a reload loses nothing.
export interface Draft {
  id: string;
  revision: number;
  name: string;
  source: string;
  mode: "progressive" | "lazy";
}

const KEY = "torres-draft";

export const newDraft = (source = "", name = "Pasted text"): Draft => ({
  id: crypto.randomUUID(),
  revision: 0,
  name,
  source,
  mode: "progressive",
});

export function loadDraft(): Draft {
  try {
    const found = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Draft> | null;
    if (found && typeof found.source === "string" && found.id && found.name)
      return { ...newDraft(), ...found };
  } catch {
    // An unreadable draft is worth nothing.
  }
  return newDraft();
}

export function saveDraft(draft: Draft) {
  try {
    localStorage.setItem(KEY, JSON.stringify(draft));
  } catch {
    // Too large, or storage is off: the page still works.
  }
}
