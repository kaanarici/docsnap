import { InputError } from "../core/errors.ts";

// One launchd StartCalendarInterval dictionary. A missing key matches every
// value, like * in cron.
export type CalendarEntry = {
	Month?: number;
	Day?: number;
	Weekday?: number;
	Hour?: number;
	Minute?: number;
};

// When a scheduled archive runs, in local time. Each form mirrors its CLI
// flag: daily "09:00", hourly 15 (the minute), weekly "mon 09:00", or five
// cron fields.
export type ScheduleWhen =
	| { daily: string }
	| { hourly: number }
	| { weekly: string }
	| { cron: string };

// launchd keeps a timer for every entry, and restricting several cron fields
// multiplies them: "*/5 9-17 * * 1-5" alone needs 540.
export const maxCalendarEntries = 256;

const scheduleKinds = ["daily", "hourly", "weekly", "cron"];
const weekdays = [
	"sunday",
	"monday",
	"tuesday",
	"wednesday",
	"thursday",
	"friday",
	"saturday",
];
const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

type Field = {
	name: string;
	min: number;
	max: number;
	names?: ReadonlyMap<string, number>;
};

const minuteField: Field = { name: "minute", min: 0, max: 59 };
const hourField: Field = { name: "hour", min: 0, max: 23 };
const dayField: Field = { name: "day of month", min: 1, max: 31 };
const monthField: Field = {
	name: "month",
	min: 1,
	max: 12,
	names: new Map(months.map((name, index) => [name, index + 1])),
};
// cron allows 7 for Sunday, as launchd does.
const weekdayField: Field = {
	name: "day of week",
	min: 0,
	max: 7,
	names: new Map(weekdays.map((name, index) => [name.slice(0, 3), index])),
};

// crontab(5) shorthands.
const macros = new Map([
	["@yearly", "0 0 1 1 *"],
	["@annually", "0 0 1 1 *"],
	["@monthly", "0 0 1 * *"],
	["@weekly", "0 0 * * 0"],
	["@daily", "0 0 * * *"],
	["@midnight", "0 0 * * *"],
	["@hourly", "0 * * * *"],
]);

export function calendarFor(when: ScheduleWhen): CalendarEntry[] {
	// JavaScript callers can pass several, or none.
	const given = Object.entries(when).filter(
		([kind, value]) => scheduleKinds.includes(kind) && value !== undefined,
	);
	if (given.length !== 1)
		throw new InputError(
			"Choose one schedule: --daily, --hourly, --weekly, or --cron",
			"For example: docsnap schedule add <url> --daily 09:00",
		);
	if ("hourly" in when) {
		if (!Number.isInteger(when.hourly) || when.hourly < 0 || when.hourly > 59)
			throw new InputError("--hourly takes a minute from 0 to 59");
		return [{ Minute: when.hourly }];
	}
	if ("daily" in when) return [clockTime(when.daily, "--daily")];
	if ("weekly" in when) {
		const [day = "", time = "", ...extra] = when.weekly.trim().split(/\s+/);
		const name = day.toLowerCase();
		const weekday = weekdays.findIndex(
			(full) => full === name || full.slice(0, 3) === name,
		);
		if (weekday < 0 || extra.length)
			throw new InputError(
				`--weekly takes a day and a time, such as mon 09:00, not "${when.weekly}"`,
			);
		return [{ Weekday: weekday, ...clockTime(time, "--weekly") }];
	}
	return cronCalendar(when.cron);
}

// The cron fields that yield exactly these entries, if any: one line for a
// calendar that expanded to many entries.
export function cronFor(entries: readonly CalendarEntry[]): string | undefined {
	const field = (key: keyof CalendarEntry) => {
		const values = [
			...new Set(entries.flatMap((entry) => entry[key] ?? [])),
		].sort((a, b) => a - b);
		return values.length ? compactList(values) : "*";
	};
	const cron = [
		field("Minute"),
		field("Hour"),
		field("Day"),
		field("Month"),
		field("Weekday"),
	].join(" ");
	try {
		return sameEntries(cronCalendar(cron), entries) ? cron : undefined;
	} catch {
		return undefined;
	}
}

function clockTime(text: string, flag: string): CalendarEntry {
	const match = /^(\d{1,2}):(\d{2})$/.exec(text);
	const hour = Number(match?.[1]);
	const minute = Number(match?.[2]);
	if (!match || hour > 23 || minute > 59)
		throw new InputError(
			`${flag} takes a 24-hour time such as 09:00, not "${text}"`,
		);
	return { Hour: hour, Minute: minute };
}

function cronCalendar(expression: string): CalendarEntry[] {
	const text = expression.trim();
	if (text.toLowerCase() === "@reboot")
		throw new InputError(
			"--cron @reboot is not a calendar time, so launchd cannot schedule it",
		);
	const fields = (macros.get(text.toLowerCase()) ?? text).split(/\s+/);
	if (!isFiveFields(fields))
		throw new InputError(
			`--cron takes five fields (minute hour day-of-month month day-of-week), not "${expression}"`,
		);
	const [minute, hour, dom, month, dow] = fields;
	const each = (
		values: number[],
		all: number,
		entry: (value: number) => CalendarEntry,
	) => (values.length === all ? [{}] : values.map(entry));
	const minutes = each(fieldValues(minute, minuteField), 60, (Minute) => ({
		Minute,
	}));
	const hours = each(fieldValues(hour, hourField), 24, (Hour) => ({ Hour }));
	const monthsOfYear = each(fieldValues(month, monthField), 12, (Month) => ({
		Month,
	}));
	const days = cronDays(expression, dom, dow);
	const count =
		monthsOfYear.length * days.length * hours.length * minutes.length;
	if (count > maxCalendarEntries)
		throw new InputError(
			`--cron "${expression}" needs ${count} launchd calendar entries; DocSnap writes at most ${maxCalendarEntries}`,
			"Restrict fewer fields, or use --hourly, --daily, or --weekly.",
		);
	return monthsOfYear.flatMap((inMonth) =>
		days.flatMap((onDay) =>
			hours.flatMap((atHour) =>
				minutes.map((atMinute) => ({
					...inMonth,
					...onDay,
					...atHour,
					...atMinute,
				})),
			),
		),
	);
}

function isFiveFields(
	fields: string[],
): fields is [string, string, string, string, string] {
	return fields.length === 5;
}

// cron runs on days matching either day field when both are restricted,
// but on days matching both when either field starts with "*" (crontab(5),
// Vixie cron). launchd starts a job when either Day or Weekday matches, so
// only the first case, or a "both" whose other field is unrestricted, fits.
function cronDays(expression: string, dom: string, dow: string) {
	const days = fieldValues(dom, dayField);
	const weekdaysOf = [
		...new Set(fieldValues(dow, weekdayField).map((day) => day % 7)),
	].sort((a, b) => a - b);
	const everyDay = days.length === 31;
	const everyWeekday = weekdaysOf.length === 7;
	const byDay = days.map((Day): CalendarEntry => ({ Day }));
	const byWeekday = weekdaysOf.map((Weekday): CalendarEntry => ({ Weekday }));
	if (dom.startsWith("*") || dow.startsWith("*")) {
		if (everyDay) return everyWeekday ? [{}] : byWeekday;
		if (everyWeekday) return byDay;
		throw new InputError(
			`--cron "${expression}" runs only on days matching both its day of month and its weekday, which launchd cannot express`,
			"launchd starts a job when either matches. Restrict only one of the two day fields.",
		);
	}
	return everyDay || everyWeekday ? [{}] : [...byDay, ...byWeekday];
}

// The values a cron field selects: numbers or names, *, lists, ranges, and
// steps. "5/15" counts from 5 to the field's end.
function fieldValues(text: string, field: Field): number[] {
	const values = new Set<number>();
	for (const item of text.split(",")) {
		const match = /^(?:\*|(\w+)(?:-(\w+))?)(?:\/(\d+))?$/.exec(item);
		if (!match) throw fieldError(text, field);
		const [, first, last, step] = match;
		const low =
			first === undefined ? field.min : fieldValue(first, text, field);
		const high =
			last !== undefined
				? fieldValue(last, text, field)
				: first === undefined || step !== undefined
					? field.max
					: low;
		const every = step === undefined ? 1 : Number(step);
		if (every < 1 || low > high) throw fieldError(text, field);
		for (let value = low; value <= high; value += every) values.add(value);
	}
	return [...values].sort((a, b) => a - b);
}

function fieldValue(token: string, text: string, field: Field) {
	const value = /^\d+$/.test(token)
		? Number(token)
		: field.names?.get(token.toLowerCase());
	if (value === undefined || value < field.min || value > field.max)
		throw fieldError(text, field);
	return value;
}

function fieldError(text: string, field: Field) {
	const names = field.names ? `, ${[...field.names.keys()].join(" ")}` : "";
	return new InputError(
		`Invalid cron ${field.name} "${text}": use ${field.min}-${field.max}${names}, *, lists, ranges, or steps`,
	);
}

// Sorted, distinct values as cron writes them: 1,2,3,5 -> 1-3,5
function compactList(values: number[]) {
	const runs: Array<{ first: number; last: number }> = [];
	for (const value of values) {
		const run = runs.at(-1);
		if (run && run.last + 1 === value) run.last = value;
		else runs.push({ first: value, last: value });
	}
	return runs
		.map(({ first, last }) =>
			last - first >= 2
				? `${first}-${last}`
				: last > first
					? `${first},${last}`
					: `${first}`,
		)
		.join(",");
}

function sameEntries(a: readonly CalendarEntry[], b: readonly CalendarEntry[]) {
	const key = (entry: CalendarEntry) =>
		JSON.stringify(entry, ["Month", "Day", "Weekday", "Hour", "Minute"]);
	const left = new Set(a.map(key));
	const right = new Set(b.map(key));
	return left.size === right.size && [...right].every((k) => left.has(k));
}
