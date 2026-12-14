"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { motionIsAllowed, useIsomorphicLayoutEffect } from "@/lib/motion";

/**
 * Enter-only CSS fade between views or tabs without cloning or re-mounting
 * outgoing stateful subtrees. Opacity only so fixed descendants stay pinned
 * to the viewport.
 */
export default function CrossFade({
  transitionKey,
  children,
  classPrefix = "motion-cross-fade",
  timeoutMs = 190,
}: {
  transitionKey: string;
  children: ReactNode;
  classPrefix?: string;
  timeoutMs?: number;
}) {
  const prevKeyRef = useRef(transitionKey);
  const [enteringKey, setEnteringKey] = useState<string | null>(null);

  useIsomorphicLayoutEffect(() => {
    if (prevKeyRef.current !== transitionKey) {
      prevKeyRef.current = transitionKey;
      setEnteringKey(motionIsAllowed() ? transitionKey : null);
    }
  }, [transitionKey]);

  useEffect(() => {
    if (!enteringKey) return;
    const timer = window.setTimeout(() => {
      setEnteringKey((current) => (current === enteringKey ? null : current));
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [enteringKey, timeoutMs]);

  const isEntering = enteringKey === transitionKey;

  return (
    <div className={classPrefix}>
      <div
        key={transitionKey}
        className={`${classPrefix}__layer ${classPrefix}__layer--${isEntering ? "entering" : "current"}`}
        onAnimationEnd={
          isEntering
            ? (e) => {
                if (e.target === e.currentTarget) setEnteringKey(null);
              }
            : undefined
        }
      >
        {children}
      </div>
    </div>
  );
}
