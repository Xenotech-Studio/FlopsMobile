/**
 * 自定义月历视图：网格展示、选日、今日高亮、前后月切换。
 * 不依赖系统日期选择器，便于后续扩展（如每日任务数、圆点等）。
 */
import React, { useMemo, useCallback, useState, useEffect, useRef, startTransition } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  FlatList,
  type ListRenderItemInfo,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import type { AppColors } from '../theme/appColors';
import { useAppTheme } from '../context/ThemeContext';
import { TASK_FONT_SIZE_BODY, TASK_FONT_SIZE_SMALL } from '../theme/typography';
import { useTimeZone } from '../context/TimeZoneContext';
import { civilDate, civilDateParts, civilDayKey, todayCivilDate } from '../utils/userTime';

function createMonthCalendarStyles(c: AppColors) {
  return StyleSheet.create({
    container: {
      paddingHorizontal: 12,
      paddingVertical: 12,
    },
    containerCompact: {
      paddingTop: 0,
      paddingBottom: 4,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 12,
    },
    arrowBtn: { padding: 4 },
    monthTitle: { fontSize: TASK_FONT_SIZE_BODY, fontWeight: '600', color: c.textPrimary },
    weekdayRow: {
      flexDirection: 'row',
      marginBottom: 6,
    },
    weekdayText: {
      flex: 1,
      textAlign: 'center',
      fontSize: TASK_FONT_SIZE_SMALL,
      color: c.textMuted,
      fontWeight: '500',
    },
    grid: {},
    gridFixed: { flex: 1 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      marginBottom: 4,
    },
    rowFixed: { flex: 1, marginBottom: 0 },
    cell: {
      flex: 1,
      aspectRatio: 1,
      justifyContent: 'center',
      alignItems: 'center',
      marginHorizontal: 2,
    },
    cellFixed: {},
    cellInner: {
      width: 40,
      height: 40,
      justifyContent: 'center',
      alignItems: 'center',
    },
    cellCircle: {
      position: 'absolute',
      width: 40,
      height: 40,
      borderRadius: 20,
    },
    /** 与聊天用户气泡一致 */
    cellCircleSelected: {
      backgroundColor: c.userBubble,
    },
    cellCircleSelectedOther: {
      backgroundColor: c.userBubble,
    },
    cellText: { fontSize: 15, color: c.textPrimary, fontWeight: '500' },
    cellTextOtherMonth: { color: c.textQuaternary },
    cellTextSelected: { color: c.onUserBubble, fontWeight: '600' },
    cellTextToday: { color: c.textPrimary, fontWeight: '800' },
    dot: {
      position: 'absolute',
      bottom: 5,
      width: 4,
      height: 4,
      borderRadius: 2,
      backgroundColor: c.textPrimary,
    },
  });
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

type CellDay = {
  date: Date;
  day: number;
  isCurrentMonth: boolean;
  isToday: boolean;
  isSelected: boolean;
};

function getDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function isSameDay(a: Date, b: Date): boolean {
  return civilDayKey(a) !== '' && civilDayKey(a) === civilDayKey(b);
}

/** 生成当月日历网格：最多 6 行 × 7 列；若最后一行全是下个月则只返回 5 行 */
function buildMonthGrid(
  viewYear: number,
  viewMonth: number,
  selected: Date,
  today: Date
): { cells: CellDay[]; rowCount: number } {
  const startWeekday = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
  const daysInMonth = getDaysInMonth(viewYear, viewMonth);
  const cells: CellDay[] = [];

  const push = (year: number, month: number, day: number, isCurrentMonth: boolean) => {
    const date = civilDate(year, month, day);
    cells.push({
      date,
      day,
      isCurrentMonth,
      isToday: isSameDay(date, today),
      isSelected: isSameDay(date, selected),
    });
  };

  const prevMonth = viewMonth === 0 ? 11 : viewMonth - 1;
  const prevYear = viewMonth === 0 ? viewYear - 1 : viewYear;
  const prevDays = getDaysInMonth(prevYear, prevMonth);

  for (let i = startWeekday - 1; i >= 0; i--) {
    push(prevYear, prevMonth, prevDays - i, false);
  }
  for (let d = 1; d <= daysInMonth; d++) {
    push(viewYear, viewMonth, d, true);
  }
  const remaining = 42 - cells.length;
  const nextMonth = viewMonth === 11 ? 0 : viewMonth + 1;
  const nextYear = viewMonth === 11 ? viewYear + 1 : viewYear;
  for (let d = 1; d <= remaining; d++) {
    push(nextYear, nextMonth, d, false);
  }
  const lastRowStart = 35;
  const lastRowHasCurrent = cells.slice(lastRowStart, 42).some((c) => c.isCurrentMonth);
  const rowCount = lastRowHasCurrent ? 6 : 5;
  return { cells, rowCount };
}

/** 仅返回该月需要几行（5 或 6），用于计算月份高度 */
function getRowCountForMonth(year: number, month: number): number {
  const startWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const daysInMonth = getDaysInMonth(year, month);
  const nextMonthDays = 42 - startWeekday - daysInMonth;
  const lastRowAllNextMonth = nextMonthDays >= 7;
  return lastRowAllNextMonth ? 5 : 6;
}

export type MonthCalendarProps = {
  selectedDate: Date;
  onSelectDate: (date: Date) => void;
  /** 显式指定展示的月份（用于纵向滚动多个月时）；不传则用 selectedDate 所在月 */
  displayYear?: number;
  displayMonth?: number;
  /** 固定高度模式（用于 snap 列表）：网格行用 flex 填满，不再用 aspectRatio */
  fixedHeight?: number;
  /** 可选：某日是否有任务等，用于未来扩展圆点等 */
  getDayExtra?: (date: Date) => { hasTask?: boolean; count?: number } | null;
  /** 是否隐藏左右箭头（在滚动模式下可隐藏） */
  hideArrows?: boolean;
  /** 是否隐藏年月行（在滚动模式下由外层仅在拖拽时显示） */
  hideHeader?: boolean;
  /** 固定行高（与 fixedHeight 搭配）：每行不再 flex 平分，而是此高度，月份总高 = 星期行 + rowCount*rowHeight */
  rowHeight?: number;
};

export function MonthCalendar({
  selectedDate,
  onSelectDate,
  displayYear: propDisplayYear,
  displayMonth: propDisplayMonth,
  fixedHeight,
  getDayExtra,
  hideArrows = false,
  hideHeader = false,
  rowHeight: propRowHeight,
}: MonthCalendarProps) {
  const { colors } = useAppTheme();
  const { timeZone } = useTimeZone();
  const styles = useMemo(() => createMonthCalendarStyles(colors), [colors]);
  const today = todayCivilDate(timeZone);
  const selectedParts = civilDateParts(selectedDate) ?? civilDateParts(today)!;
  const viewYear = propDisplayYear ?? selectedParts.year;
  const viewMonth = propDisplayMonth ?? selectedParts.month - 1;

  const { cells: grid, rowCount } = useMemo(
    () => buildMonthGrid(viewYear, viewMonth, selectedDate, today),
    [viewYear, viewMonth, selectedDate, today]
  );

  const goPrevMonth = () => {
    const selectedDay = selectedParts.day;
    if (viewMonth === 0) {
      onSelectDate(civilDate(viewYear - 1, 11, Math.min(selectedDay, 31)));
    } else {
      const daysInPrev = getDaysInMonth(viewYear, viewMonth - 1);
      onSelectDate(civilDate(viewYear, viewMonth - 1, Math.min(selectedDay, daysInPrev)));
    }
  };

  const goNextMonth = () => {
    const selectedDay = selectedParts.day;
    if (viewMonth === 11) {
      onSelectDate(civilDate(viewYear + 1, 0, Math.min(selectedDay, 31)));
    } else {
      const daysInNext = getDaysInMonth(viewYear, viewMonth + 1);
      onSelectDate(civilDate(viewYear, viewMonth + 1, Math.min(selectedDay, daysInNext)));
    }
  };

  const monthTitle = `${viewYear}年${viewMonth + 1}月`;

  return (
    <View
      style={[
        styles.container,
        fixedHeight != null && { height: fixedHeight },
        fixedHeight != null && hideHeader && styles.containerCompact,
      ]}
    >
      {!hideHeader && (
        <View style={styles.header}>
          {hideArrows ? (
            <View style={styles.arrowBtn} />
          ) : (
            <TouchableOpacity onPress={goPrevMonth} style={styles.arrowBtn} hitSlop={8}>
              <Ionicons name="chevron-back" size={22} color={colors.textSecondary} />
            </TouchableOpacity>
          )}
          <Text style={styles.monthTitle}>{monthTitle}</Text>
          {hideArrows ? (
            <View style={styles.arrowBtn} />
          ) : (
            <TouchableOpacity onPress={goNextMonth} style={styles.arrowBtn} hitSlop={8}>
              <Ionicons name="chevron-forward" size={22} color={colors.textSecondary} />
            </TouchableOpacity>
          )}
        </View>
      )}
      <View style={styles.weekdayRow}>
        {WEEKDAYS.map((w) => (
          <Text key={w} style={styles.weekdayText}>
            {w}
          </Text>
        ))}
      </View>
      <View
        style={[
          styles.grid,
          fixedHeight != null && styles.gridFixed,
        ]}
      >
        {Array.from({ length: rowCount }, (_, row) => (
          <View
            key={row}
            style={[
              styles.row,
              fixedHeight != null && styles.rowFixed,
              propRowHeight != null && { height: propRowHeight, marginBottom: 0 },
            ]}
          >
            {grid.slice(row * 7, row * 7 + 7).map((cell, col) => {
              const extra = getDayExtra?.(cell.date);
              return (
                <TouchableOpacity
                  key={col}
                  style={[
                    styles.cell,
                    fixedHeight != null && styles.cellFixed,
                  ]}
                  onPress={() => onSelectDate(cell.date)}
                  activeOpacity={0.7}
                >
                  <View style={styles.cellInner}>
                    {cell.isSelected && (
                      <View
                        style={[
                          styles.cellCircle,
                          cell.isToday ? styles.cellCircleSelected : styles.cellCircleSelectedOther,
                        ]}
                      />
                    )}
                    <Text
                      style={[
                        styles.cellText,
                        !cell.isCurrentMonth && styles.cellTextOtherMonth,
                        cell.isToday && styles.cellTextToday,
                        cell.isSelected && styles.cellTextSelected,
                      ]}
                    >
                      {cell.day}
                    </Text>
                    {extra?.hasTask !== false && (extra?.count ?? 0) > 0 && (
                      <View
                        style={[
                          styles.dot,
                          cell.isSelected && { backgroundColor: colors.onUserBubble },
                        ]}
                      />
                    )}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}

// --- 纵向滚动切换月份（snap），每行固定高度、月份高度随行数变化 ---

const MONTHS_RANGE = 24;
const CALENDAR_ROW_HEIGHT = 44;
const CALENDAR_WEEKDAY_HEIGHT = 28;
const CALENDAR_VERTICAL_PAD = 8;
const CALENDAR_TITLE_HEIGHT = 28;

function getMonthHeight(rowCount: number): number {
  return (
    CALENDAR_TITLE_HEIGHT +
    CALENDAR_VERTICAL_PAD +
    CALENDAR_WEEKDAY_HEIGHT +
    rowCount * CALENDAR_ROW_HEIGHT +
    CALENDAR_VERTICAL_PAD
  );
}

/** 当前可能的最大/最小月份高度，供父级预留或动画用 */
export const CALENDAR_MONTH_HEIGHT_MAX = getMonthHeight(6);
export const CALENDAR_MONTH_HEIGHT_MIN = getMonthHeight(5);

type MonthItem = { year: number; month: number };

function buildMonths(center: Date): MonthItem[] {
  const centerParts = civilDateParts(center)!;
  const start = new Date(Date.UTC(centerParts.year, centerParts.month - 1 - MONTHS_RANGE, 1));
  const items: MonthItem[] = [];
  for (let i = 0; i < MONTHS_RANGE * 2 + 1; i++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1));
    items.push({ year: d.getUTCFullYear(), month: d.getUTCMonth() });
  }
  return items;
}

export type MonthCalendarScrollProps = {
  selectedDate: Date;
  onSelectDate: (date: Date) => void;
  getDayExtra?: (date: Date) => { hasTask?: boolean; count?: number } | null;
};

function getSnappedIndexFromScrollY(y: number, heights: number[], offsets: number[]): number {
  for (let i = 0; i < heights.length; i++) {
    const end = offsets[i] + heights[i];
    if (y < end) return i;
  }
  return heights.length - 1;
}

function isSameDayScroll(a: Date, b: Date): boolean {
  return isSameDay(a, b);
}

function createScrollMonthTitleStyle(c: AppColors) {
  return StyleSheet.create({
    monthTitleWrap: {
      height: CALENDAR_TITLE_HEIGHT,
      justifyContent: 'center',
      alignItems: 'center',
    },
    monthTitle: { fontSize: TASK_FONT_SIZE_BODY, fontWeight: '600', color: c.textPrimary },
  });
}

export function MonthCalendarScroll({
  selectedDate,
  onSelectDate,
  getDayExtra,
}: MonthCalendarScrollProps) {
  const { colors } = useAppTheme();
  const { timeZone } = useTimeZone();
  const scrollStyles = useMemo(() => createScrollMonthTitleStyle(colors), [colors]);
  const today = todayCivilDate(timeZone);
  const todayKey = civilDayKey(today);
  const monthsList = useMemo(() => {
    const [year, month, day] = todayKey.split('-').map(Number);
    return buildMonths(civilDate(year, month - 1, day));
  }, [todayKey]);
  const monthHeights = useMemo(
    () => monthsList.map((item) => getMonthHeight(getRowCountForMonth(item.year, item.month))),
    [monthsList],
  );
  const cumulativeOffsets = useMemo(() => {
    let sum = 0;
    return monthHeights.map((height) => {
      const offset = sum;
      sum += height;
      return offset;
    });
  }, [monthHeights]);

  const initialIndex = useMemo(() => {
    const parts = civilDateParts(selectedDate) ?? civilDateParts(today)!;
    const i = monthsList.findIndex((x) => x.year === parts.year && x.month === parts.month - 1);
    return Math.max(0, i >= 0 ? i : MONTHS_RANGE);
  }, [monthsList, selectedDate, today]);

  const [currentHeight, setCurrentHeight] = useState(() => monthHeights[initialIndex]);
  const [optimisticDate, setOptimisticDate] = useState<Date | null>(null);
  const lastSnappedIndexRef = useRef(initialIndex);
  const displaySelected = optimisticDate ?? selectedDate;

  useEffect(() => {
    setCurrentHeight(monthHeights[initialIndex]);
    lastSnappedIndexRef.current = initialIndex;
  }, [initialIndex, monthHeights]);

  useEffect(() => {
    if (
      optimisticDate &&
      selectedDate &&
      isSameDayScroll(optimisticDate, selectedDate)
    ) {
      setOptimisticDate(null);
    }
  }, [selectedDate, optimisticDate]);

  const handleSelectDate = useCallback(
    (date: Date) => {
      setOptimisticDate(date);
      startTransition(() => {
        onSelectDate(date);
      });
    },
    [onSelectDate]
  );

  const onScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = e.nativeEvent.contentOffset.y;
      const idx = getSnappedIndexFromScrollY(y, monthHeights, cumulativeOffsets);
      setCurrentHeight(monthHeights[idx]);
      if (idx !== lastSnappedIndexRef.current) {
        lastSnappedIndexRef.current = idx;
        const item = monthsList[idx];
        const todayParts = civilDateParts(today)!;
        const isCurrentMonth =
          item.year === todayParts.year && item.month === todayParts.month - 1;
        const dateToSelect = isCurrentMonth
          ? today
          : civilDate(item.year, item.month, 1);
        setOptimisticDate(dateToSelect);
        onSelectDate(dateToSelect);
      }
    },
    [cumulativeOffsets, monthHeights, monthsList, onSelectDate, today]
  );

  const getItemLayout = useCallback((_: unknown, index: number) => {
    return {
      length: monthHeights[index],
      offset: cumulativeOffsets[index],
      index,
    };
  }, [cumulativeOffsets, monthHeights]);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MonthItem>) => {
      const h = monthHeights[index];
      const calendarHeight = h - CALENDAR_TITLE_HEIGHT;
      return (
        <View style={{ height: h }}>
          <View style={scrollStyles.monthTitleWrap}>
            <Text style={scrollStyles.monthTitle}>
              {item.year}年{item.month + 1}月
            </Text>
          </View>
          <MonthCalendar
            displayYear={item.year}
            displayMonth={item.month}
            selectedDate={displaySelected}
            onSelectDate={handleSelectDate}
            fixedHeight={calendarHeight}
            rowHeight={CALENDAR_ROW_HEIGHT}
            getDayExtra={getDayExtra}
            hideArrows
            hideHeader
          />
        </View>
      );
    },
    [displaySelected, handleSelectDate, getDayExtra, monthHeights, scrollStyles]
  );

  return (
    <View style={{ height: currentHeight }}>
      <FlatList<MonthItem>
        data={monthsList}
        keyExtractor={(item) => `${item.year}-${item.month}`}
        renderItem={renderItem}
        getItemLayout={getItemLayout}
        initialScrollIndex={initialIndex}
        initialNumToRender={3}
        snapToOffsets={cumulativeOffsets}
        snapToAlignment="start"
        decelerationRate="fast"
        showsVerticalScrollIndicator={false}
        onMomentumScrollEnd={onScrollEnd}
        onScrollEndDrag={onScrollEnd}
      />
    </View>
  );
}
