"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import Lenis from "lenis";

// Routes whose pages manage their own scroll containers.
const DISABLED_PREFIXES = ["/admin", "/manager", "/dashboard"];

/**
 * True when the node is (or sits inside) an element that scrolls on its own
 * vertically. Lenis must leave those alone, otherwise it swallows the wheel
 * and nested lists, sidebars and dropdowns stop scrolling.
 */
function isInsideScrollableArea(node: HTMLElement): boolean {
  let el: HTMLElement | null = node;
  while (el && el !== document.body && el !== document.documentElement) {
    const overflowY = window.getComputedStyle(el).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      el.scrollHeight > el.clientHeight
    ) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Boots Lenis smooth-scroll for public pages.
 * Re-evaluated on every route change: this component lives in the root
 * layout, so it stays mounted when moving between public and admin pages.
 */
export default function SmoothScroll() {
  const pathname = usePathname();

  useEffect(() => {
    if (typeof window === "undefined") return;

    // Respect reduced-motion preference
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // Admin/manager/dashboard shells scroll internally; never smooth them
    if (DISABLED_PREFIXES.some((p) => pathname.startsWith(p))) return;

    const lenis = new Lenis({
      duration: 1.15,
      easing: (t: number) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
      wheelMultiplier: 1,
      touchMultiplier: 1.2,
      prevent: isInsideScrollableArea,
    });

    let rafId: number;
    const raf = (time: number) => {
      lenis.raf(time);
      rafId = requestAnimationFrame(raf);
    };
    rafId = requestAnimationFrame(raf);

    return () => {
      cancelAnimationFrame(rafId);
      lenis.destroy();
    };
  }, [pathname]);

  return null;
}
