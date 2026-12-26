import React, { useEffect, useRef, useState } from 'react';
import mermaid from 'mermaid';
import { useTheme } from '../../contexts/ThemeContext';
import { renderMermaidSvg } from '../../lib/mermaid';

interface MermaidProps {
  chart: string;
  className?: string;
}

// Unique ID per render call (mermaid.render requires a unique id)
let counter = 0;

export const Mermaid: React.FC<MermaidProps> = ({ chart, className = '' }) => {
  const ref = useRef<HTMLDivElement>(null);
  const { theme } = useTheme();
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!chart || !ref.current) return;

    const isDark = theme === 'dark';
    mermaid.initialize({
      startOnLoad: false,
      theme: isDark ? 'dark' : 'base',
      securityLevel: 'strict',
      themeVariables: {
        primaryColor: '#3b82f6',
        primaryTextColor: '#ffffff',
        primaryBorderColor: '#2563eb',
        lineColor: isDark ? '#64748b' : '#94a3b8',
        fontSize: '14px',
      },
      flowchart: { useMaxWidth: true, curve: 'basis' },
    });

    const id = `mermaid-svg-${counter++}`;
    mermaid
      .render(id, chart)
      .then(({ svg, bindFunctions }: { svg: string; bindFunctions?: (el: Element) => void }) => {
        if (cancelled || !ref.current) return;
        // No innerHTML: the SVG string is parsed, scrubbed of anything
        // executable and adopted as a DOM node (see lib/mermaid.ts).
        if (!renderMermaidSvg(ref.current, svg)) {
          setError(true);
          return;
        }
        // `click <node> href <url>` arrives as a plain <a href> around the node,
        // also with securityLevel 'strict' (mermaid 13); unsafe targets are
        // dropped by the scrubbing in lib/mermaid.ts.
        bindFunctions?.(ref.current);
        setError(false);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });

    return () => { cancelled = true; };
  }, [chart, theme]);

  if (error) {
    return (
      <div className={`flex items-center justify-center py-10 text-sm text-gray-500 dark:text-slate-400 ${className}`}>
        Diagramm konnte nicht dargestellt werden.
      </div>
    );
  }

  return (
    <div
      ref={ref}
      className={`flex justify-center py-4 bg-gray-50/50 dark:bg-slate-900/50 rounded-xl border dark:border-slate-800 overflow-x-auto ${className}`}
    />
  );
};
