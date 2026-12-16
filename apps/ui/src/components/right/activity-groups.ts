/** Only combine adjacent activity. A reply, request or failure ends the group. */
export function activityGroups<T>(rows: readonly T[], isActivity: (row: T) => boolean) {
  const groups: { first: T; activity: T[] }[] = [];
  for (const row of rows) {
    const previous = groups.at(-1);
    if (!isActivity(row)) groups.push({ first: row, activity: [] });
    else if (previous?.activity.length) previous.activity.push(row);
    else groups.push({ first: row, activity: [row] });
  }
  return groups;
}
