// Routine schedules in everyday words (concept 3.14), shared by hub and app.
// Keep it dependency-free: the app imports it through the @server alias.

export type ScheduleKind = "once" | "daily" | "weekly" | "monthly" | "cron";

/** What the routine editor shows; turned into a cron expression (or a date-time for "once"). */
export interface ScheduleModel {
  kind: ScheduleKind;
  /** "HH:MM" */
  time: string;
  /** weekly: 0 = Sunday … 6 = Saturday */
  days: number[];
  /** monthly: 1–31 */
  dayOfMonth: number;
  /** once: "YYYY-MM-DD" */
  date: string;
  /** cron: the free expression */
  cron: string;
}

const ONCE = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/;
const NUM = /^\d{1,2}$/;

const pad = (n: number) => String(n).padStart(2, "0");

/** Reads a stored schedule into the editor model; anything unusual stays a free cron expression. */
export function parseSchedule(schedule: string): ScheduleModel {
  const base: ScheduleModel = { kind: "cron", time: "08:00", days: [1], dayOfMonth: 1, date: "", cron: schedule };
  const once = schedule.match(ONCE);
  if (once) return { ...base, kind: "once", date: once[1]!, time: once[2]!, cron: "" };
  const f = schedule.trim().split(/\s+/);
  if (f.length !== 5) return base;
  const [min, hour, dom, month, dow] = f as [string, string, string, string, string];
  if (!NUM.test(min) || !NUM.test(hour) || month !== "*") return base;
  const time = `${pad(Number(hour))}:${pad(Number(min))}`;
  if (dom === "*" && dow === "*") return { ...base, kind: "daily", time };
  if (dom === "*") {
    const days = expandDays(dow);
    if (days) return { ...base, kind: "weekly", time, days };
    return base;
  }
  if (NUM.test(dom) && dow === "*") return { ...base, kind: "monthly", time, dayOfMonth: Number(dom) };
  return base;
}

function expandDays(field: string): number[] | null {
  const days = new Set<number>();
  for (const piece of field.split(",")) {
    const range = piece.match(/^(\d)-(\d)$/);
    if (range) {
      for (let d = Number(range[1]); d <= Number(range[2]); d++) days.add(d % 7);
    } else if (/^\d$/.test(piece)) {
      days.add(Number(piece) % 7);
    } else {
      return null;
    }
  }
  return [...days].sort((a, b) => a - b);
}

/** The stored form of an editor model. */
export function buildSchedule(model: ScheduleModel): string {
  const [hh, mm] = (model.time || "08:00").split(":").map(Number) as [number, number];
  switch (model.kind) {
    case "once":
      return `${model.date}T${pad(hh)}:${pad(mm)}`;
    case "daily":
      return `${mm} ${hh} * * *`;
    case "weekly":
      return `${mm} ${hh} * * ${(model.days.length ? model.days : [1]).join(",")}`;
    case "monthly":
      return `${mm} ${hh} ${model.dayOfMonth} * *`;
    case "cron":
      return model.cron.trim();
  }
}

const DAY_NAMES = {
  de: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
};

function joinList(items: string[], lang: "de" | "en"): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} ${lang === "de" ? "und" : "and"} ${items.at(-1)}`;
}

/** "jeden Montag um 08:00", "täglich um 07:30", "einmalig am 2. Dezember um 08:00", … */
export function describeSchedule(schedule: string, lang: "de" | "en"): string {
  const m = parseSchedule(schedule);
  const de = lang === "de";
  switch (m.kind) {
    case "once": {
      const [y, mo, d] = m.date.split("-").map(Number) as [number, number, number];
      const date = new Date(Date.UTC(y, mo - 1, d, 12)).toLocaleDateString(de ? "de-DE" : "en-GB", {
        timeZone: "UTC",
        day: "numeric",
        month: "long",
        year: "numeric",
      });
      return de ? `einmalig am ${date} um ${m.time}` : `once on ${date} at ${m.time}`;
    }
    case "daily":
      return de ? `täglich um ${m.time}` : `every day at ${m.time}`;
    case "weekly": {
      const key = m.days.join(",");
      if (key === "1,2,3,4,5") return de ? `werktags um ${m.time}` : `on weekdays at ${m.time}`;
      if (key === "0,6") return de ? `am Wochenende um ${m.time}` : `at weekends at ${m.time}`;
      // Monday first, Sunday last.
      const ordered = [...m.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
      const names = joinList(ordered.map((d) => DAY_NAMES[lang][d]!), lang);
      return de ? `jeden ${names} um ${m.time}` : `every ${names} at ${m.time}`;
    }
    case "monthly":
      return de ? `monatlich am ${m.dayOfMonth}. um ${m.time}` : `monthly on day ${m.dayOfMonth} at ${m.time}`;
    case "cron":
      return describeCron(schedule, lang);
  }
}

function describeCron(schedule: string, lang: "de" | "en"): string {
  const de = lang === "de";
  const f = schedule.trim().split(/\s+/);
  if (f.length === 5 && f.slice(2).every((x) => x === "*")) {
    const [min, hour] = f as [string, string];
    const everyMin = min.match(/^\*\/(\d+)$/);
    if (everyMin && hour === "*") return de ? `alle ${everyMin[1]} Minuten` : `every ${everyMin[1]} minutes`;
    const everyHour = hour.match(/^\*\/(\d+)$/);
    if (NUM.test(min) && everyHour) return de ? `alle ${everyHour[1]} Stunden zur Minute ${min}` : `every ${everyHour[1]} hours at minute ${min}`;
    if (NUM.test(min) && hour === "*") return de ? `stündlich zur Minute ${min}` : `hourly at minute ${min}`;
  }
  return de ? `nach Zeitplan „${schedule}“` : `on the schedule "${schedule}"`;
}

/** "Mo., 01.12., 08:00" in the routine's time zone. */
export function formatWhen(at: number, timezone: string, lang: "de" | "en"): string {
  return new Date(at).toLocaleString(lang === "de" ? "de-DE" : "en-GB", {
    timeZone: timezone,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
