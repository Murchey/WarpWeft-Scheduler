package com.warpweft.solver.model;

import java.util.ArrayList;
import java.util.List;

/**
 * A group of classes that attend elective courses together. All blocks run in
 * the same slot; member classes are released (no regular lesson) in that slot.
 */
public record ElectiveGroup(
    String id, String name, String subjectId, int weeklyPeriods,
    List<String> classIds, List<ElectiveBlock> blocks, List<String> fixedSlotIds
) {
    public ElectiveGroup {
        classIds = List.copyOf(classIds == null ? new ArrayList<>() : classIds);
        blocks = List.copyOf(blocks == null ? new ArrayList<>() : blocks);
        fixedSlotIds = List.copyOf(fixedSlotIds == null ? new ArrayList<>() : fixedSlotIds);
    }

    /** Group lessons without a pinned slot; the solver picks the slot itself. */
    public ElectiveGroup(String id, String name, String subjectId, int weeklyPeriods,
                         List<String> classIds, List<ElectiveBlock> blocks) {
        this(id, name, subjectId, weeklyPeriods, classIds, blocks, List.of());
    }

    /**
     * Slot pinned to lesson {@code index}, or null when this occurrence is free.
     * Lesson i is pinned to fixedSlotIds[i]; extra lessons stay free.
     */
    public String fixedSlotAt(int index) {
        return index >= 0 && index < fixedSlotIds.size() ? fixedSlotIds.get(index) : null;
    }
}
