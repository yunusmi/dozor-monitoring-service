// The adapter of this feature to @dozor/contracts (the boundary of T-114, app/api/contracts-boundary.test.ts). New code of the feature
// imports the contract from here; source.ts still imports the package directly and is on the list to migrate.
export { Vacation, MAX_LISTED_VACATIONS, MAX_CALENDAR_VACATIONS, CreateScheduleRequest, LayerSettingsRequest, MAX_LAYER_MEMBERS, MAX_LISTED_OVERRIDES, MAX_RESTRICTIONS, OverrideItem, ScheduleUpdateRequest, ScheduleView } from '@dozor/contracts/oncall';
