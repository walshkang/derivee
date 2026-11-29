import { useState, useRef, useEffect } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { ThemeSetting } from '../utils/theme';

interface BottomSheetProps {
  children: ComponentChildren;
  detents?: number[]; // percentages, e.g. [15, 50, 90]
  defaultDetent?: number;
  activeDetent?: number;
  onDetentChange?: (detent: number) => void;
  isOpen: boolean;
  theme?: ThemeSetting;
  onThemeChange?: (theme: ThemeSetting) => void;
}

import { findScrollableAncestor, shouldYieldToScroll } from '../utils/bottomSheetScroll';

export function BottomSheet({
  children,
  detents = [15, 50, 90],
  defaultDetent = 15,
  activeDetent,
  onDetentChange,
  isOpen,
  theme,
  onThemeChange,
}: BottomSheetProps) {
  const [currentDetentIndex, setCurrentDetentIndex] = useState(() => {
    const initial = activeDetent !== undefined ? activeDetent : defaultDetent;
    const idx = detents.indexOf(initial);
    return idx !== -1 ? idx : 0;
  });

  const sheetRef = useRef<HTMLDivElement>(null);
  const startY = useRef(0);
  const currentY = useRef(0);
  const isDragging = useRef(false);
  const isMouseDragging = useRef(false);
  const mouseMoved = useRef(false);
  const isInnerScroll = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);

  // We map detent percentages to viewport heights
  const currentDetent = detents[currentDetentIndex] ?? detents[0];
  const currentHeight = isOpen ? currentDetent : 0;
  const minDetent = detents[0] ?? 15;
  const maxDetent = detents[detents.length - 1] ?? 90;
  const midDetent = detents.length >= 3 ? detents[1] : maxDetent;

  const setDetentByIndex = (nextIndex: number) => {
    const clampedIdx = Math.max(0, Math.min(detents.length - 1, nextIndex));
    setCurrentDetentIndex(clampedIdx);
    onDetentChange?.(detents[clampedIdx]);
    if (sheetRef.current) {
      sheetRef.current.style.transition = 'height 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
      sheetRef.current.style.height = `${detents[clampedIdx]}dvh`;
    }
  };

  const handleCycleDetent = () => {
    if (detents.length <= 1) return;
    if (currentDetentIndex < detents.length - 1) {
      setDetentByIndex(currentDetentIndex + 1);
    } else {
      const midIdx = detents.indexOf(midDetent);
      setDetentByIndex(midIdx !== -1 && midIdx !== currentDetentIndex ? midIdx : 0);
    }
  };

  const handleToggleCollapse = () => {
    if (currentDetent <= minDetent) {
      const midIdx = detents.indexOf(midDetent);
      setDetentByIndex(midIdx !== -1 ? midIdx : detents.length - 1);
    } else {
      setDetentByIndex(0);
    }
  };

  const handleToggleMaximize = () => {
    if (currentDetent >= maxDetent) {
      const midIdx = detents.indexOf(midDetent);
      setDetentByIndex(midIdx !== -1 && midIdx !== detents.length - 1 ? midIdx : 0);
    } else {
      setDetentByIndex(detents.length - 1);
    }
  };

  const handleTouchStart = (e: TouchEvent) => {
    if (!e.touches || e.touches.length === 0) return;
    const target = e.target as HTMLElement | null;
    startY.current = e.touches[0].clientY;
    currentY.current = e.touches[0].clientY;
    isInnerScroll.current = false;

    const isHandle = Boolean(
      target && (target as Element).closest?.('.bottom-sheet-handle-container, .sheet-header-area')
    );
    const isButton = Boolean(target && (target as Element).closest?.('button'));
    if (isHandle && !isButton) {
      isDragging.current = true;
      if (sheetRef.current) {
        sheetRef.current.style.transition = 'none';
      }
    } else {
      isDragging.current = false;
    }
  };

  const handleTouchMove = (e: TouchEvent) => {
    if (!e.touches || e.touches.length === 0) return;
    const deltaY = e.touches[0].clientY - startY.current;

    if (isInnerScroll.current) {
      return; // Committed to native scroll for this gesture
    }

    if (!isDragging.current) {
      const target = e.target as HTMLElement | null;
      if (target && (target as Element).closest?.('button')) {
        return;
      }
      const scrollable = findScrollableAncestor(target, contentRef.current);
      if (shouldYieldToScroll(scrollable, deltaY)) {
        isInnerScroll.current = true;
        return; // Yield to native scroll — do not set isDragging, do not preventDefault
      }

      // If we don't yield (inner container at scroll edge or not scrollable), engage sheet drag
      if (Math.abs(deltaY) > 0) {
        isDragging.current = true;
        if (sheetRef.current) {
          sheetRef.current.style.transition = 'none';
        }
      }
    }

    if (!isDragging.current) return;

    if (Math.abs(deltaY) > 0) {
      e.preventDefault();
    }
    
    currentY.current = e.touches[0].clientY;
    if (sheetRef.current) {
      const vh = window.innerHeight;
      const currentHeightPx = (detents[currentDetentIndex] / 100) * vh;
      const newHeightPx = currentHeightPx - deltaY;
      const newHeightPercent = Math.max(0, Math.min(100, (newHeightPx / vh) * 100));
      sheetRef.current.style.height = `${newHeightPercent}dvh`;
    }
  };

  const handleTouchEnd = () => {
    isInnerScroll.current = false;
    if (!isDragging.current) return;
    isDragging.current = false;
    if (sheetRef.current) {
      sheetRef.current.style.transition = 'height 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
      
      const deltaY = currentY.current - startY.current;
      const threshold = window.innerHeight * 0.05; // 5% of screen height to trigger state change
      
      let nextIndex = currentDetentIndex;
      if (deltaY < -threshold && currentDetentIndex < detents.length - 1) {
        // Dragged up
        nextIndex = currentDetentIndex + 1;
      } else if (deltaY > threshold && currentDetentIndex > 0) {
        // Dragged down
        nextIndex = currentDetentIndex - 1;
      }
      
      setDetentByIndex(nextIndex);
    }
  };

  const handleMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const isHandle = Boolean(
      target && (target as Element).closest?.('.bottom-sheet-handle-container, .sheet-header-area')
    );
    const isInteractive = Boolean(target && (target as Element).closest?.('button, a, input'));
    if (!isHandle || isInteractive) return;

    startY.current = e.clientY;
    currentY.current = e.clientY;
    isMouseDragging.current = true;
    mouseMoved.current = false;
    if (sheetRef.current) {
      sheetRef.current.style.transition = 'none';
    }
  };

  const handleMouseMove = (e: MouseEvent) => {
    if (!isMouseDragging.current) return;
    const deltaY = e.clientY - startY.current;
    if (Math.abs(deltaY) >= 4) {
      mouseMoved.current = true;
    }
    currentY.current = e.clientY;
    if (sheetRef.current && mouseMoved.current) {
      const vh = window.innerHeight;
      const currentHeightPx = (detents[currentDetentIndex] / 100) * vh;
      const newHeightPx = currentHeightPx - deltaY;
      const newHeightPercent = Math.max(0, Math.min(100, (newHeightPx / vh) * 100));
      sheetRef.current.style.height = `${newHeightPercent}dvh`;
    }
  };

  const handleMouseUp = () => {
    if (!isMouseDragging.current) return;
    isMouseDragging.current = false;
    if (!mouseMoved.current) {
      if (sheetRef.current) {
        sheetRef.current.style.transition = 'height 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
      }
      return;
    }
    const deltaY = currentY.current - startY.current;
    const threshold = window.innerHeight * 0.05;
    let nextIndex = currentDetentIndex;
    if (deltaY < -threshold && currentDetentIndex < detents.length - 1) {
      nextIndex = currentDetentIndex + 1;
    } else if (deltaY > threshold && currentDetentIndex > 0) {
      nextIndex = currentDetentIndex - 1;
    }
    setDetentByIndex(nextIndex);
  };

  useEffect(() => {
    if (activeDetent !== undefined) {
      const idx = detents.indexOf(activeDetent);
      if (idx !== -1) {
        setCurrentDetentIndex(idx);
        if (sheetRef.current) {
          sheetRef.current.style.transition = 'height 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)';
          sheetRef.current.style.height = `${detents[idx]}dvh`;
        }
      }
    }
  }, [activeDetent, detents]);

  useEffect(() => {
    const sheet = sheetRef.current;
    if (sheet) {
      sheet.addEventListener('touchstart', handleTouchStart, { passive: false });
      sheet.addEventListener('touchmove', handleTouchMove, { passive: false });
      sheet.addEventListener('touchend', handleTouchEnd);
      sheet.addEventListener('mousedown', handleMouseDown);
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
      return () => {
        sheet.removeEventListener('touchstart', handleTouchStart);
        sheet.removeEventListener('touchmove', handleTouchMove);
        sheet.removeEventListener('touchend', handleTouchEnd);
        sheet.removeEventListener('mousedown', handleMouseDown);
        window.removeEventListener('mousemove', handleMouseMove);
        window.removeEventListener('mouseup', handleMouseUp);
      };
    }
  }, [currentDetentIndex]);


  return (
    <div 
      ref={sheetRef}
      class="bottom-sheet"
      data-detent={detents[currentDetentIndex]}
      style={{
        height: `${currentHeight}dvh`,
        transition: 'height 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275)',
        visibility: currentHeight === 0 ? 'hidden' : 'visible'
      }}
    >
      <div
        class="bottom-sheet-handle-container"
        onClick={() => {
          if (mouseMoved.current) {
            mouseMoved.current = false;
            return;
          }
          handleCycleDetent();
        }}
        title="Click or drag to resize panel"
      >
        <div class="bottom-sheet-handle" />
      </div>
      {theme !== undefined && (
        <div class="sheet-header-area">
          <div class="sheet-display-row">
            <span class="sheet-display-label">Display</span>
            <div class="sheet-header-right-controls">
              <div class="theme-toggle-group" role="radiogroup" aria-label="Theme selection">
                <button
                  type="button"
                  class={`theme-toggle-btn theme-toggle-system ${theme === 'system' ? 'active' : ''}`}
                  onClick={() => onThemeChange?.('system')}
                  role="radio"
                  aria-checked={theme === 'system'}
                  title="System preference"
                >
                  System
                </button>
                <button
                  type="button"
                  class={`theme-toggle-btn theme-toggle-light ${theme === 'light' ? 'active' : ''}`}
                  onClick={() => onThemeChange?.('light')}
                  role="radio"
                  aria-checked={theme === 'light'}
                  title="Light theme"
                >
                  Light
                </button>
                <button
                  type="button"
                  class={`theme-toggle-btn theme-toggle-dark ${theme === 'dark' ? 'active' : ''}`}
                  onClick={() => onThemeChange?.('dark')}
                  role="radio"
                  aria-checked={theme === 'dark'}
                  title="Dark theme"
                >
                  Dark
                </button>
              </div>
              <div class="sheet-detent-controls">
                <button
                  type="button"
                  class={`sheet-detent-btn ${currentDetent <= minDetent ? 'active' : ''}`}
                  data-testid="sheet-collapse-btn"
                  aria-label={currentDetent <= minDetent ? 'Restore panel' : 'Minimize panel'}
                  title={currentDetent <= minDetent ? 'Restore panel' : 'Minimize panel'}
                  onClick={handleToggleCollapse}
                >
                  {currentDetent <= minDetent ? '▾ Show' : '−'}
                </button>
                <button
                  type="button"
                  class={`sheet-detent-btn ${currentDetent >= maxDetent ? 'active' : ''}`}
                  data-testid="sheet-maximize-btn"
                  aria-label={currentDetent >= maxDetent ? 'Restore panel size' : 'Maximize panel'}
                  title={currentDetent >= maxDetent ? 'Restore panel size' : 'Maximize panel'}
                  onClick={handleToggleMaximize}
                >
                  {currentDetent >= maxDetent ? '⤡ Split' : '⤢ Max'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <div class="bottom-sheet-content" ref={contentRef}>
        {children}
      </div>
    </div>
  );
}
