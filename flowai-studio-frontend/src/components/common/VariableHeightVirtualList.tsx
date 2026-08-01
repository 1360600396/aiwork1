import {
  CSSProperties,
  ReactNode,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

export interface VariableHeightVirtualListHandle {
  scrollToBottom: (behavior?: ScrollBehavior) => void
}

interface VariableHeightVirtualListProps {
  className?: string
  itemCount: number
  itemKey: (index: number) => string
  renderItem: (index: number) => ReactNode
  estimatedItemHeight?: number
  overscan?: number
  paddingStart?: number
  paddingEnd?: number
  horizontalPadding?: number
  itemGap?: number
  followOutput?: boolean
  bottomThreshold?: number
  onAtBottomChange?: (atBottom: boolean) => void
}

interface MeasuredItemProps {
  itemKey: string
  top: number
  horizontalPadding: number
  itemGap: number
  onHeightChange: (key: string, height: number) => void
  children: ReactNode
}

const MeasuredItem: React.FC<MeasuredItemProps> = ({
  itemKey,
  top,
  horizontalPadding,
  itemGap,
  onHeightChange,
  children,
}) => {
  const elementRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = elementRef.current
    if (!element) return

    const reportHeight = () => {
      onHeightChange(itemKey, element.getBoundingClientRect().height)
    }

    reportHeight()
    const observer = new ResizeObserver(reportHeight)
    observer.observe(element)
    return () => observer.disconnect()
  }, [itemKey, onHeightChange])

  const style: CSSProperties = {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    boxSizing: 'border-box',
    padding: `0 ${horizontalPadding}px ${itemGap}px`,
    transform: `translate3d(0, ${top}px, 0)`,
  }

  return (
    <div ref={elementRef} style={style}>
      {children}
    </div>
  )
}

const findStartIndex = (
  offsets: number[],
  heights: number[],
  target: number,
) => {
  let low = 0
  let high = offsets.length - 1
  let result = offsets.length

  while (low <= high) {
    const middle = (low + high) >> 1
    if (offsets[middle] + heights[middle] >= target) {
      result = middle
      high = middle - 1
    } else {
      low = middle + 1
    }
  }

  return result
}

const findEndIndex = (offsets: number[], target: number) => {
  let low = 0
  let high = offsets.length - 1
  let result = offsets.length - 1

  while (low <= high) {
    const middle = (low + high) >> 1
    if (offsets[middle] > target) {
      result = middle
      high = middle - 1
    } else {
      low = middle + 1
    }
  }

  return result
}

const VariableHeightVirtualList = forwardRef<
  VariableHeightVirtualListHandle,
  VariableHeightVirtualListProps
>(({
  className,
  itemCount,
  itemKey,
  renderItem,
  estimatedItemHeight = 96,
  overscan = 320,
  paddingStart = 0,
  paddingEnd = 0,
  horizontalPadding = 0,
  itemGap = 0,
  followOutput = false,
  bottomThreshold = 80,
  onAtBottomChange,
}, ref) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const heightCacheRef = useRef(new Map<string, number>())
  const scrollFrameRef = useRef<number | null>(null)
  const latestScrollTopRef = useRef(0)
  const atBottomRef = useRef(true)
  const previousFollowOutputRef = useRef(followOutput)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [measurementVersion, setMeasurementVersion] = useState(0)

  const keys = useMemo(
    () => Array.from({ length: itemCount }, (_, index) => itemKey(index)),
    [itemCount, itemKey],
  )

  useEffect(() => {
    const activeKeys = new Set(keys)
    for (const key of heightCacheRef.current.keys()) {
      if (!activeKeys.has(key)) {
        heightCacheRef.current.delete(key)
      }
    }
  }, [keys])

  const layout = useMemo(() => {
    const offsets: number[] = []
    const heights: number[] = []
    let nextOffset = paddingStart

    for (const key of keys) {
      const height = heightCacheRef.current.get(key) ?? estimatedItemHeight
      offsets.push(nextOffset)
      heights.push(height)
      nextOffset += height
    }

    return {
      offsets,
      heights,
      totalHeight: nextOffset + paddingEnd,
    }
  }, [
    estimatedItemHeight,
    keys,
    measurementVersion,
    paddingEnd,
    paddingStart,
  ])

  const visibleRange = useMemo(() => {
    if (itemCount === 0) return { start: 0, end: -1 }

    const visibleHeight = viewportHeight || 480
    const startTarget = Math.max(0, scrollTop - overscan)
    const endTarget = scrollTop + visibleHeight + overscan
    const start = Math.min(
      itemCount - 1,
      findStartIndex(layout.offsets, layout.heights, startTarget),
    )
    const end = Math.min(
      itemCount - 1,
      findEndIndex(layout.offsets, endTarget),
    )

    return { start, end: Math.max(start, end) }
  }, [
    itemCount,
    layout.heights,
    layout.offsets,
    overscan,
    scrollTop,
    viewportHeight,
  ])

  const updateAtBottom = useCallback(() => {
    const container = containerRef.current
    if (!container) return
    const distance =
      container.scrollHeight - container.scrollTop - container.clientHeight
    const nextAtBottom = distance <= bottomThreshold
    if (nextAtBottom !== atBottomRef.current) {
      atBottomRef.current = nextAtBottom
      onAtBottomChange?.(nextAtBottom)
    }
  }, [bottomThreshold, onAtBottomChange])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const container = containerRef.current
    if (!container) return
    atBottomRef.current = true
    onAtBottomChange?.(true)
    container.scrollTo({
      top: container.scrollHeight,
      behavior,
    })
  }, [onAtBottomChange])

  useImperativeHandle(ref, () => ({ scrollToBottom }), [scrollToBottom])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return

    const updateViewportHeight = () => {
      setViewportHeight(container.clientHeight)
    }

    updateViewportHeight()
    const observer = new ResizeObserver(updateViewportHeight)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    const shouldForceFollow =
      followOutput && !previousFollowOutputRef.current
    previousFollowOutputRef.current = followOutput

    if (followOutput && (atBottomRef.current || shouldForceFollow)) {
      scrollToBottom('auto')
    }
  }, [followOutput, itemCount, layout.totalHeight, scrollToBottom])

  useEffect(() => {
    return () => {
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current)
      }
    }
  }, [])

  const handleScroll = useCallback(() => {
    const container = containerRef.current
    if (!container) return
    latestScrollTopRef.current = container.scrollTop
    updateAtBottom()

    if (scrollFrameRef.current !== null) return
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null
      setScrollTop(latestScrollTopRef.current)
    })
  }, [updateAtBottom])

  const handleHeightChange = useCallback((key: string, height: number) => {
    const previousHeight = heightCacheRef.current.get(key)
    if (previousHeight !== undefined && Math.abs(previousHeight - height) < 0.5) {
      return
    }
    heightCacheRef.current.set(key, height)
    setMeasurementVersion((version) => version + 1)
  }, [])

  const renderedItems: ReactNode[] = []
  for (let index = visibleRange.start; index <= visibleRange.end; index += 1) {
    const key = keys[index]
    renderedItems.push(
      <MeasuredItem
        key={key}
        itemKey={key}
        top={layout.offsets[index]}
        horizontalPadding={horizontalPadding}
        itemGap={itemGap}
        onHeightChange={handleHeightChange}
      >
        {renderItem(index)}
      </MeasuredItem>,
    )
  }

  return (
    <div
      ref={containerRef}
      className={className}
      onScroll={handleScroll}
    >
      <div
        style={{
          position: 'relative',
          height: layout.totalHeight,
          minHeight: '100%',
        }}
      >
        {renderedItems}
      </div>
    </div>
  )
})

VariableHeightVirtualList.displayName = 'VariableHeightVirtualList'

export default VariableHeightVirtualList
