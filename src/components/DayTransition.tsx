"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { motionIsAllowed, useIsomorphicLayoutEffect } from "@/lib/motion";

interface EnterState {
  key: string;
  kind: "left" | "right" | "fade";
}

/**
 * Enter-only directional slide/fade for day-to-day navigation. Never clones
 * outgoing stateful trees or disables pointer-events on incoming content.
 */
export default function DayTransition({
  transitionKey,
  children,
}: {
  transitionKey: string;
  children: ReactNode;
}) {
  const prevKeyRef = useRef(transitionKey);
  const [enter, setEnter] = useState<EnterState | null>(null);

  useIsomorphicLayoutEffect(() => {
    const prevKey = prevKeyRef.current;
    if (prevKey !== transitionKey) {
      prevKeyRef.current = transitionKey;
      if (motionIsAllowed()) {
        const priorDate = prevKey.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "";
        const nextDate = transitionKey.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "";
        let kind: "left" | "right" | "fade" = "fade";
        if (priorDate && nextDate && priorDate !== nextDate) {
          kind = nextDate > priorDate ? "left" : "right";
        }
        setEnter({ key: transitionKey, kind });
      } else {
        setEnter(null);
      }
    }
  }, [transitionKey]);

  useEffect(() => {
    if (!enter) return;
    const activeKey = enter.key;
    const timer = window.setTimeout(() => {
      setEnter((cur) => (cur?.key === activeKey ? null : cur));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [enter]);

  const enterClass =
    enter?.key === transitionKey
      ? `motion-day-layer--entering-${enter.kind}`
      : "motion-day-layer--current";

  return (
    <div className="motion-day-slide">
      <div
        key={transitionKey}
        className={`motion-day-layer ${enterClass}`}
        onAnimationEnd={
          enter?.key === transitionKey
            ? (e) => {
                if (e.target === e.currentTarget) setEnter(null);
              }
            : undefined
        }
      >
        {children}
      </div>
    </div>
  );
}
