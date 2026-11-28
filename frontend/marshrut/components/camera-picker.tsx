"use client";

import { useEffect, useRef, useState } from "react";
import type { CameraMode } from "./session";

const modes = [
  ["3D", "Наклонная карта"],
  ["2D", "Вид сверху"],
  ["3F", "За автобусом"],
] as const;

export function CameraPicker({
  mode,
  canFollow,
  onChange,
}: {
  mode: CameraMode;
  canFollow: boolean;
  onChange: (mode: CameraMode) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!expanded) return;
    group.current
      ?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
      ?.focus();
    function dismiss(event: PointerEvent) {
      if (!group.current?.contains(event.target as Node)) setExpanded(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [expanded]);

  return (
    <div
      className="camera-picker"
      ref={group}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !expanded) return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        button.current?.focus();
      }}
    >
      <button
        className="glass tool"
        ref={button}
        type="button"
        aria-label="Режим камеры"
        aria-expanded={expanded}
        aria-controls="camera-choices"
        onClick={() => setExpanded(!expanded)}
      >
        {mode}
      </button>
      {expanded && (
        <div
          className="glass camera-choices"
          id="camera-choices"
          role="group"
          aria-label="Виды камеры"
        >
          {modes.map(([value, label]) => (
            <button
              key={value}
              type="button"
              disabled={value === "3F" && !canFollow}
              aria-pressed={value === mode}
              onClick={() => {
                onChange(value);
                setExpanded(false);
                button.current?.focus();
              }}
            >
              <b>{value}</b>
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
