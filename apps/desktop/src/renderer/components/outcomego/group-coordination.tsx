import type { BotView } from "@outcomego/contracts";
import {
  groupMemberLimit,
  type GroupCoordinationInput,
  type GroupMode,
  type GroupWakePolicy,
} from "@outcomego/product-core/selection";
import { Crown } from "lucide-react";
import { useId } from "react";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import { Label } from "../ui/label";

export type { GroupCoordinationInput, GroupMode, GroupWakePolicy };

/** Small pill marking a coordinated group in the sidebar, header and member list. */
export function CoordinatedBadge({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <span
      className={cn(
        "inline-flex max-w-24 shrink-0 items-center gap-1 truncate rounded-[4px] bg-primary/10 px-1.5 py-px text-[11px] font-normal leading-[15px] text-primary",
        className
      )}
      data-coordinated-badge=""
    >
      <Crown aria-hidden="true" className="size-3 shrink-0" />
      {t("Coordinated")}
    </span>
  );
}

export function CoordinatorBadge({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-[4px] bg-primary/10 px-1.5 py-px text-[11px] font-normal leading-[15px] text-primary",
        className
      )}
      data-coordinator-badge=""
    >
      <Crown aria-hidden="true" className="size-3 shrink-0" />
      {t("Coordinator")}
    </span>
  );
}

function Segmented<Value extends string>({
  ariaLabel,
  disabled,
  onChange,
  options,
  value,
}: {
  ariaLabel: string;
  disabled?: boolean;
  onChange: (value: Value) => void;
  options: Array<{ value: Value; label: string; disabled?: boolean; title?: string }>;
  value: Value;
}) {
  return (
    <div
      aria-label={ariaLabel}
      className="flex w-full rounded-[9px] bg-subtle p-1"
      role="radiogroup"
    >
      {options.map((option) => {
        const active = option.value === value;
        const optionDisabled = disabled || option.disabled;
        return (
          <button
            aria-checked={active}
            className={cn(
              "min-h-8 min-w-0 flex-1 truncate rounded-[7px] px-2 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/35 disabled:pointer-events-none disabled:opacity-45",
              active
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
            disabled={optionDisabled}
            key={option.value}
            onClick={() => onChange(option.value)}
            role="radio"
            title={option.title}
            type="button"
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Mode / coordinator / wake-policy fields shared by group creation and group
 * settings. Fields stack vertically so narrow panes never squeeze them.
 * `members` are the currently selected bots; the coordinator defaults to the
 * first of them when the stored pick is no longer selected.
 */
export function GroupCoordinationFields({
  disabled,
  members,
  onChange,
  value,
}: {
  disabled?: boolean;
  members: BotView[];
  onChange: (value: GroupCoordinationInput) => void;
  value: GroupCoordinationInput;
}) {
  const { t } = useI18n();
  const coordinatorSelectId = useId();
  const coordinated = value.groupMode === "coordinated";
  const relayTooMany = members.length > groupMemberLimit("relay");
  const coordinatorBotId =
    value.coordinatorBotId && members.some((member) => member.id === value.coordinatorBotId)
      ? value.coordinatorBotId
      : (members[0]?.id ?? null);

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-1.5">
        <Label className="text-[12px] font-normal text-muted-foreground">{t("Group mode")}</Label>
        <Segmented<GroupMode>
          ariaLabel={t("Group mode")}
          disabled={disabled}
          onChange={(groupMode) =>
            onChange({
              ...value,
              groupMode,
              coordinatorBotId: groupMode === "coordinated" ? coordinatorBotId : null,
            })
          }
          options={[
            {
              value: "relay",
              label: t("Relay group"),
              disabled: relayTooMany,
              title: relayTooMany
                ? t("Relay groups hold up to {count} Bots. Remove members first.", {
                    count: groupMemberLimit("relay"),
                  })
                : undefined,
            },
            { value: "coordinated", label: t("Coordinated group") },
          ]}
          value={value.groupMode}
        />
        <p className="text-[12px] leading-4 text-muted-foreground">
          {coordinated
            ? t(
                "A coordinator Bot delegates work to up to {count} members and reviews the results against a shared goal.",
                { count: groupMemberLimit("coordinated") }
              )
            : t("Members answer in turns, up to {count} Bots.", {
                count: groupMemberLimit("relay"),
              })}
        </p>
        {relayTooMany && coordinated && (
          <p className="text-[12px] leading-4 text-muted-foreground">
            {t("Relay groups hold up to {count} Bots. Remove members first.", {
              count: groupMemberLimit("relay"),
            })}
          </p>
        )}
      </div>
      {coordinated && (
        <>
          <div className="grid gap-1.5">
            <Label
              className="text-[12px] font-normal text-muted-foreground"
              htmlFor={coordinatorSelectId}
            >
              {t("Coordinator")}
            </Label>
            <select
              className="h-9 w-full min-w-0 rounded-[7px] border border-input bg-background px-2.5 text-[13px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-45"
              disabled={disabled || members.length === 0}
              id={coordinatorSelectId}
              onChange={(event) =>
                onChange({ ...value, coordinatorBotId: event.target.value || null })
              }
              value={coordinatorBotId ?? ""}
            >
              {members.length === 0 && <option value="">{t("Select members first")}</option>}
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label className="text-[12px] font-normal text-muted-foreground">
              {t("Wake policy")}
            </Label>
            <Segmented<GroupWakePolicy>
              ariaLabel={t("Wake policy")}
              disabled={disabled}
              onChange={(wakePolicy) => onChange({ ...value, wakePolicy })}
              options={[
                { value: "chief_first", label: t("Coordinator answers first") },
                { value: "all_turns", label: t("Everyone takes turns") },
              ]}
              value={value.wakePolicy}
            />
            <p className="text-[12px] leading-4 text-muted-foreground">
              {value.wakePolicy === "chief_first"
                ? t("Your messages wake the coordinator, who delegates to members.")
                : t("Your messages wake every member in turn.")}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
