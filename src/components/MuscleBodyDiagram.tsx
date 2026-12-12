"use client";

import type { KeyboardEvent } from "react";
import type { MuscleRegionProgress, ProgressStatus } from "@/lib/api-client";
import {
  BACK_MUSCLE_REGIONS,
  FRONT_MUSCLE_REGIONS,
  type MuscleRegionId,
} from "@/lib/muscle-regions";

export type ProgressMetric = "strength" | "volume";

interface MuscleBodyDiagramProps {
  regions: MuscleRegionProgress[];
  metric: ProgressMetric;
  selectedId: MuscleRegionId;
  onSelect: (id: MuscleRegionId) => void;
}

export function formatDeltaLabel(
  deltaPct: number | null,
  status: ProgressStatus,
): string {
  if (deltaPct !== null) {
    if (Math.abs(deltaPct) < 0.05) return "0%";
    const rounded = Math.round(deltaPct * 10) / 10;
    const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    return `${rounded > 0 ? "+" : ""}${text}%`;
  }
  return status === "baseline" ? "NEW" : "—";
}

export function statusColorToken(status: ProgressStatus): string {
  switch (status) {
    case "up":
      return "var(--ok)";
    case "down":
      return "var(--over)";
    case "flat":
      return "var(--ink-dim)";
    case "baseline":
      return "var(--accent)";
    default:
      return "var(--ink-faint)";
  }
}

function regionFill(status: ProgressStatus): string {
  switch (status) {
    case "up":
      return "color-mix(in srgb, var(--ok) 28%, transparent)";
    case "down":
      return "color-mix(in srgb, var(--over) 26%, transparent)";
    case "flat":
      return "color-mix(in srgb, var(--ink-dim) 18%, transparent)";
    case "baseline":
      return "color-mix(in srgb, var(--accent) 22%, transparent)";
    default:
      return "var(--panel)";
  }
}

function regionStroke(status: ProgressStatus, selected: boolean): string {
  if (selected) return "var(--ink)";
  switch (status) {
    case "up":
      return "var(--ok)";
    case "down":
      return "var(--over)";
    case "flat":
      return "var(--ink-dim)";
    case "baseline":
      return "var(--accent)";
    default:
      return "var(--line)";
  }
}

export default function MuscleBodyDiagram({
  regions,
  metric,
  selectedId,
  onSelect,
}: MuscleBodyDiagramProps) {
  const byId = new Map<MuscleRegionId, MuscleRegionProgress>(
    regions.map((r) => [r.id, r]),
  );

  const getMetric = (id: MuscleRegionId) => {
    const r = byId.get(id);
    if (!r) {
      return {
        label: id,
        shortLabel: id,
        deltaPct: null as number | null,
        status: "idle" as ProgressStatus,
        sets: 0,
      };
    }
    const deltaPct =
      metric === "strength" ? r.strengthDeltaPct : r.volumeDeltaPct;
    const status = metric === "strength" ? r.strengthStatus : r.volumeStatus;
    return {
      label: r.label,
      shortLabel: r.shortLabel,
      deltaPct,
      status,
      sets: r.currentSets,
    };
  };

  const regionSvgProps = (id: MuscleRegionId) => {
    const m = getMetric(id);
    const selected = selectedId === id;
    const labelText = `${m.label}: ${formatDeltaLabel(m.deltaPct, m.status)}`;
    return {
      role: "button" as const,
      tabIndex: 0,
      "aria-label": labelText,
      "aria-pressed": selected,
      onClick: () => onSelect(id),
      onKeyDown: (e: KeyboardEvent<SVGGElement>) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(id);
        }
      },
      fill: regionFill(m.status),
      stroke: regionStroke(m.status, selected),
      strokeWidth: selected ? 1.6 : 0.9,
      className: "cursor-pointer transition-colors focus:outline-none",
    };
  };

  const renderCalloutButton = (
    id: MuscleRegionId,
    align: "left" | "right",
  ) => {
    const m = getMetric(id);
    const selected = selectedId === id;
    const deltaText = formatDeltaLabel(m.deltaPct, m.status);
    const tone = statusColorToken(m.status);

    return (
      <button
        key={id}
        type="button"
        onClick={() => onSelect(id)}
        aria-pressed={selected}
        aria-label={`${m.label} ${deltaText}`}
        className={`w-full rounded border px-1.5 py-1 sm:px-2 sm:py-1.5 transition-colors flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-0.5 sm:gap-1.5 ${
          align === "right" ? "items-end text-right" : "items-start text-left"
        }`}
        style={{
          background: selected ? "var(--panel)" : "var(--panel-2)",
          borderColor: selected ? "var(--ink)" : "var(--line)",
        }}
      >
        <span
          className={`text-2xs uppercase tracking-wider truncate max-w-full ${
            selected ? "text-ink font-semibold" : "text-ink-faint"
          }`}
        >
          <span className="sm:hidden">{m.shortLabel}</span>
          <span className="hidden sm:inline">{m.label}</span>
        </span>
        <span
          className="num text-xs font-bold leading-none shrink-0"
          style={{ color: tone }}
        >
          {deltaText}
        </span>
      </button>
    );
  };

  const leaderStroke = (id: MuscleRegionId) =>
    selectedId === id ? "var(--ink)" : "var(--line)";

  return (
    <div>
      <div className="flex items-stretch gap-1 sm:gap-3">
        {/* Left column: Front 5 muscles */}
        <div className="w-[82px] sm:w-[144px] shrink-0 flex flex-col justify-between gap-1">
          {FRONT_MUSCLE_REGIONS.map((id) => renderCalloutButton(id, "left"))}
        </div>

        {/* Center: Front & Back anatomical SVG */}
        <div className="flex-1 min-w-0 flex flex-col items-center justify-center">
          <svg
            viewBox="0 0 220 226"
            className="w-full h-auto max-w-[280px] block select-none"
            role="img"
            aria-label="Front and back muscle progress diagram"
          >
            {/* ── FRONT SILHOUETTE (centered x=56) ───────────────────── */}
            <g
              fill="var(--panel-2)"
              stroke="var(--line)"
              strokeWidth="0.95"
              strokeLinejoin="round"
            >
              {/* Head & neck */}
              <circle cx="56" cy="20" r="10.5" />
              <path d="M51 30 L51 37 L61 37 L61 30" />
              {/* Torso & arms base */}
              <path d="M36 40 L76 40 L84 48 L88 76 L92 108 L86 112 L81 84 L77 68 L74 114 L38 114 L35 68 L31 84 L26 112 L20 108 L24 76 L28 48 Z" />
              {/* Legs & feet base */}
              <path d="M38 114 L54 114 L53 166 L51 206 L44 206 L41 166 L36 114 Z" />
              <path d="M58 114 L74 114 L76 166 L71 206 L64 206 L61 166 L58 114 Z" />
            </g>

            {/* Front interactive muscle groups */}
            <g {...regionSvgProps("shoulders")}>
              <path d="M37 40 C30 41 25 48 25 58 L34 61 L39 46 Z" />
              <path d="M75 40 C82 41 87 48 87 58 L78 61 L73 46 Z" />
            </g>

            <g {...regionSvgProps("chest")}>
              <path d="M40 44 L55 46 L55 66 C48 67 41 64 38 58 Z" />
              <path d="M72 44 L57 46 L57 66 C64 67 71 64 74 58 Z" />
            </g>

            <g {...regionSvgProps("biceps")}>
              <path d="M26 61 L34 63 L33 86 L24 85 Z" />
              <path d="M86 61 L78 63 L79 86 L88 85 Z" />
            </g>

            <g {...regionSvgProps("core")}>
              <path d="M43 69 L69 69 L68 110 L44 110 Z" />
              <line
                x1="56"
                y1="71"
                x2="56"
                y2="108"
                stroke="currentColor"
                strokeOpacity="0.25"
                strokeWidth="0.6"
              />
              <line
                x1="45"
                y1="81"
                x2="67"
                y2="81"
                stroke="currentColor"
                strokeOpacity="0.2"
                strokeWidth="0.6"
              />
              <line
                x1="45"
                y1="93"
                x2="67"
                y2="93"
                stroke="currentColor"
                strokeOpacity="0.2"
                strokeWidth="0.6"
              />
            </g>

            <g {...regionSvgProps("quads")}>
              <path d="M39 116 L54 116 L52 162 L40 160 Z" />
              <path d="M73 116 L58 116 L60 162 L72 160 Z" />
            </g>

            {/* Front leader lines to left edge */}
            <g
              fill="none"
              strokeWidth="0.85"
              strokeDasharray="2 2"
              pointerEvents="none"
            >
              <path d="M0 18 L16 18 L29 48" stroke={leaderStroke("shoulders")} />
              <path d="M0 65 L14 65 L42 56" stroke={leaderStroke("chest")} />
              <path d="M0 113 L14 113 L27 75" stroke={leaderStroke("biceps")} />
              <path d="M0 161 L18 161 L46 92" stroke={leaderStroke("core")} />
              <path d="M0 206 L20 206 L42 140" stroke={leaderStroke("quads")} />
            </g>

            {/* ── BACK SILHOUETTE (centered x=164) ────────────────────── */}
            <g
              fill="var(--panel-2)"
              stroke="var(--line)"
              strokeWidth="0.95"
              strokeLinejoin="round"
            >
              <circle cx="164" cy="20" r="10.5" />
              <path d="M159 30 L159 37 L169 37 L169 30" />
              <path d="M144 40 L184 40 L192 48 L196 76 L200 108 L194 112 L189 84 L185 68 L182 114 L146 114 L143 68 L139 84 L134 112 L128 108 L132 76 L136 48 Z" />
              <path d="M146 114 L162 114 L161 166 L159 206 L152 206 L149 166 L146 114 Z" />
              <path d="M166 114 L182 114 L184 166 L179 206 L172 206 L169 166 L166 114 Z" />
            </g>

            {/* Back rear-delt accent mirrors shoulders */}
            <g {...regionSvgProps("shoulders")}>
              <path d="M145 40 C138 41 133 48 133 58 L142 61 L147 46 Z" />
              <path d="M183 40 C190 41 195 48 195 58 L186 61 L181 46 Z" />
            </g>

            <g {...regionSvgProps("back")}>
              <path d="M156 38 L172 38 L182 54 L176 88 L152 88 L146 54 Z" />
              <line
                x1="164"
                y1="40"
                x2="164"
                y2="87"
                stroke="currentColor"
                strokeOpacity="0.22"
                strokeWidth="0.6"
              />
            </g>

            <g {...regionSvgProps("triceps")}>
              <path d="M134 61 L142 63 L141 86 L132 85 Z" />
              <path d="M194 61 L186 63 L187 86 L196 85 Z" />
            </g>

            <g {...regionSvgProps("glutes")}>
              <path d="M147 93 L163 93 L163 116 C155 117 148 114 146 108 Z" />
              <path d="M181 93 L165 93 L165 116 C173 117 180 114 182 108 Z" />
            </g>

            <g {...regionSvgProps("hamstrings")}>
              <path d="M147 119 L162 119 L160 160 L149 158 Z" />
              <path d="M181 119 L166 119 L168 160 L179 158 Z" />
            </g>

            <g {...regionSvgProps("calves")}>
              <path d="M149 166 L160 166 L158 197 L151 197 Z" />
              <path d="M179 166 L168 166 L170 197 L177 197 Z" />
            </g>

            {/* Back leader lines to right edge */}
            <g
              fill="none"
              strokeWidth="0.85"
              strokeDasharray="2 2"
              pointerEvents="none"
            >
              <path d="M220 18 L202 18 L176 56" stroke={leaderStroke("back")} />
              <path d="M220 65 L204 65 L193 74" stroke={leaderStroke("triceps")} />
              <path d="M220 113 L202 113 L178 106" stroke={leaderStroke("glutes")} />
              <path d="M220 161 L200 161 L178 140" stroke={leaderStroke("hamstrings")} />
              <path d="M220 206 L200 206 L177 182" stroke={leaderStroke("calves")} />
            </g>

            {/* Front / Back labels */}
            <text
              x="56"
              y="222"
              textAnchor="middle"
              fill="var(--ink-faint)"
              fontSize="8.5"
              fontWeight="600"
              letterSpacing="1.2"
            >
              FRONT
            </text>
            <text
              x="164"
              y="222"
              textAnchor="middle"
              fill="var(--ink-faint)"
              fontSize="8.5"
              fontWeight="600"
              letterSpacing="1.2"
            >
              BACK
            </text>
          </svg>
        </div>

        {/* Right column: Back 5 muscles */}
        <div className="w-[82px] sm:w-[144px] shrink-0 flex flex-col justify-between gap-1">
          {BACK_MUSCLE_REGIONS.map((id) => renderCalloutButton(id, "right"))}
        </div>
      </div>

      {/* Compact legend matching TrendsCard style (square swatches) */}
      <div className="mt-2.5 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-2xs text-ink-faint">
        {[
          { color: "var(--ok)", label: "up" },
          { color: "var(--ink-dim)", label: "flat" },
          { color: "var(--over)", label: "down" },
          { color: "var(--accent)", label: "new" },
          { color: "var(--line)", label: "untrained" },
        ].map((item) => (
          <span key={item.label} className="flex items-center gap-1">
            <span
              className="inline-block h-2 w-2"
              style={{ background: item.color }}
              aria-hidden="true"
            />
            {item.label}
          </span>
        ))}
      </div>
    </div>
  );
}
