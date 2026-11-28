import { useState, useEffect, useMemo } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  ReferenceLine,
} from "recharts";
import {
  fetchTBAEventMatches,
  fetchStatboticsEventTeamMatches,
  fetchStatboticsTeamSeason,
} from "@/lib/api";
import { buildTimelines, seasonTrend, slimTbaMatch } from "@/lib/chartData";
import type { SeasonTrend, SlimMatch, SlimTeamMatch } from "@/lib/chartData";

// ── Charts: season trends ─────────────────────────────────────────────────────

const GRID = { strokeDasharray: "3 3", stroke: "currentColor", opacity: 0.12 };
const AXIS = { stroke: "currentColor", opacity: 0.35 };
const AXIS_TICK = { fontSize: 10, fill: "currentColor", opacity: 0.7 };
const fmt = (n: number) => String(Math.round(n * 10) / 10);

function SeasonTrendChart({
  title,
  hint,
  valueLabel,
  trend,
  color,
  loading,
}: {
  title: string;
  hint: string;
  valueLabel: string;
  trend: SeasonTrend;
  color: string;
  loading: boolean;
}) {
  const { rows, events } = trend;
  const step = Math.max(1, Math.ceil(rows.length / 8));
  const ticks = rows.filter((r) => (r.i - 1) % step === 0).map((r) => r.i);

  return (
    <div className="bg-card border border-border rounded-xl p-4 space-y-3">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="text-[10px] text-muted-foreground">{hint}</p>
      </div>

      {rows.length === 0 ? (
        <div className="flex items-center justify-center h-40 text-muted-foreground text-sm">
          {loading ? "Loading season matches…" : "No data for this season yet"}
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={240}>
          <LineChart data={rows} margin={{ top: 20, right: 12, bottom: 0, left: -16 }}>
            <CartesianGrid {...GRID} vertical={false} />
            <XAxis
              type="number"
              dataKey="i"
              domain={[0.5, rows.length + 0.5]}
              ticks={ticks}
              tick={AXIS_TICK}
              tickLine={AXIS}
              axisLine={AXIS}
            />
            <YAxis tick={AXIS_TICK} tickLine={AXIS} axisLine={AXIS} domain={["auto", "auto"]} />
            <Tooltip
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const r = payload[0].payload as SeasonTrend["rows"][number];
                return (
                  <div className="bg-popover border border-border rounded-lg px-3 py-2 text-xs shadow-xl">
                    <p className="text-muted-foreground mb-1 font-mono">{r.event.slice(4)} {r.label}</p>
                    <p className="font-semibold" style={{ color }}>{valueLabel}: {fmt(r.value)}</p>
                    {r.score !== undefined && <p className="text-muted-foreground">This match: {fmt(r.score)}</p>}
                  </div>
                );
              }}
            />
            {/* One divider where each event starts, labelled with its event code. */}
            {events.map((e) => (
              <ReferenceLine
                key={e.event}
                x={e.start - 0.5}
                stroke="currentColor"
                strokeOpacity={0.45}
                strokeDasharray="4 3"
                label={({ viewBox }: { viewBox: { x: number; y: number } }) => (
                  <text x={viewBox.x + 4} y={viewBox.y - 6} fontSize={10} fill="currentColor" opacity={0.75}>
                    {e.event.slice(4)}
                  </text>
                )}
              />
            ))}
            <Line
              type="monotone"
              dataKey="value"
              name={valueLabel}
              stroke={color}
              strokeWidth={2}
              dot={rows.length <= 40 ? { r: 2, fill: color } : false}
              activeDot={{ r: 4 }}
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

/** EPA and average score across the team's whole season. Mounted only while
 *  the Overview tab is open, so the season fetch waits until it's wanted. */
function SeasonCharts({ teamNumber, eventKey, eventYear }: { teamNumber: number; eventKey: string; eventYear: number }) {
  const want = `${teamNumber}|${eventKey}|${eventYear}`;
  const [loaded, setLoaded] = useState<{ key: string; matches: SlimMatch[]; teamMatches: SlimTeamMatch[] } | null>(null);
  // Ignore a previous team's data while this one loads.
  const src = loaded?.key === want ? loaded : null;

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      fetchStatboticsTeamSeason(teamNumber, eventYear).catch(() => ({ matches: [], teamMatches: [] })),
      eventKey ? fetchTBAEventMatches(eventKey).catch(() => null) : null,
      eventKey ? fetchStatboticsEventTeamMatches(eventKey).catch(() => null) : null,
    ]).then(([season, tba, eventTeamMatches]) => {
      if (cancelled) return;
      setLoaded({
        key: `${teamNumber}|${eventKey}|${eventYear}`,
        // Current-event TBA matches first: the first copy of a key wins, and
        // TBA has scores before Statbotics does.
        matches: [...(Array.isArray(tba) ? tba.map(slimTbaMatch) : []), ...season.matches],
        teamMatches: [...(eventTeamMatches ?? []), ...season.teamMatches],
      });
    });
    return () => { cancelled = true; };
  }, [teamNumber, eventKey, eventYear]);

  const { epa, score } = useMemo(() => {
    const timeline = (metric: string) =>
      buildTimelines({
        teams: [teamNumber], scope: "season", eventKey, metric,
        matches: src?.matches ?? [], teamMatches: src?.teamMatches ?? [],
        submissions: [], fieldColumns: [],
      })[teamNumber] ?? [];
    return {
      epa: seasonTrend(timeline("epaEvent"), "epaEvent"),
      score: seasonTrend(timeline("avgScore"), "avgScore", true),
    };
  }, [src, teamNumber, eventKey]);

  return (
    <>
      <SeasonTrendChart
        title="EPA Over Time"
        hint="going into each match · dashed line = new event"
        valueLabel="EPA"
        trend={epa}
        color="var(--primary)"
        loading={src === null}
      />
      <SeasonTrendChart
        title="Avg Score Over Time"
        hint="running average of alliance score · dashed line = new event"
        valueLabel="Avg score"
        trend={score}
        color="#60a5fa"
        loading={src === null}
      />
    </>
  );
}

export default SeasonCharts;
