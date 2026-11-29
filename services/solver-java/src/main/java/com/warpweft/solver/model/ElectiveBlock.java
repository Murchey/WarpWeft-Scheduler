package com.warpweft.solver.model;

/**
 * One parallel block (并行班) of an elective group. {@code subjectId} lets a split
 * class run two different subjects at the same time; blank falls back to the
 * group subject.
 */
public record ElectiveBlock(String id, String name, String teacherId, String roomType, String subjectId) {
    public ElectiveBlock(String id, String name, String teacherId, String roomType) {
        this(id, name, teacherId, roomType, "");
    }

    /** Subject actually taught in this block. */
    public String resolvedSubjectId(String groupSubjectId) {
        return subjectId == null || subjectId.isBlank() ? groupSubjectId : subjectId;
    }
}
