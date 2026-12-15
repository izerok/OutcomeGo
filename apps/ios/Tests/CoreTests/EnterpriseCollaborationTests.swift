import Foundation
import XCTest

@testable import OutcomeGoCore

final class EnterpriseCollaborationTests: XCTestCase {
  private func makeDelegation(
    status: EnterpriseDelegationStatus = .pendingAcceptance,
    lockVersion: Int = 1
  ) -> EnterpriseDelegationSummary {
    EnterpriseDelegationSummary(
      id: "del-1",
      hubDelegationId: "hub-del-1",
      direction: "inbound",
      originInitiatorUserId: "user-alice",
      originOutcomeRef: "ent:e1:outcome:o1",
      senderUserId: "user-alice",
      assigneeUserId: "user-bob",
      costCenterOrProject: "proj-q4",
      purpose: "Verify Q4 report",
      scope: EnterpriseDelegationScope(
        projectId: "proj-q4",
        allowedResources: ["ledger:q4", "summary:q4"],
        allowForwarding: true
      ),
      originScopeCeiling: EnterpriseDelegationScope(
        projectId: "proj-q4",
        allowedResources: ["ledger:q4", "summary:q4"],
        allowForwarding: true
      ),
      expectedDeliverable: "Audited Q4 summary",
      status: status,
      acceptanceLockVersion: lockVersion
    )
  }

  func testWorkspaceEntriesHiddenInPersonalSpaceAndVisibleInEnterpriseSpace() {
    XCTAssertTrue(
      EnterpriseCollaborationValidator.visibleWorkspaceEntries(isEnterpriseSpace: false).isEmpty
    )
    XCTAssertEqual(
      EnterpriseCollaborationValidator.visibleWorkspaceEntries(isEnterpriseSpace: true),
      ["enterprise_collaboration", "enterprise_templates"]
    )
  }

  func testDirectorySanitizationForbidsRemoteBotControlAndGuestDelegation() {
    let member = EnterpriseDirectoryEntry(
      userId: " user-alice ",
      displayName: " Alice ",
      role: .member,
      delegatable: true,
      controllableBot: true
    ).sanitized()
    XCTAssertEqual(member.userId, "user-alice")
    XCTAssertFalse(member.controllableBot)
    XCTAssertTrue(member.delegatable)

    let guest = EnterpriseDirectoryEntry(
      userId: "user-guest",
      displayName: "Guest",
      role: .guest,
      delegatable: true,
      controllableBot: true
    ).sanitized()
    XCTAssertFalse(guest.delegatable)
    XCTAssertFalse(guest.controllableBot)
  }

  func testThreeStateDecisionAndOriginPreservingForwardValidation() {
    let delegation = makeDelegation()
    XCTAssertTrue(
      EnterpriseCollaborationValidator.validateDecision(
        delegation: delegation,
        decision: .accept
      ).valid
    )
    XCTAssertTrue(
      EnterpriseCollaborationValidator.validateDecision(
        delegation: delegation,
        decision: .acceptNarrowed,
        narrowedResources: ["ledger:q4"]
      ).valid
    )
    XCTAssertEqual(
      EnterpriseCollaborationValidator.validateDecision(
        delegation: delegation,
        decision: .acceptNarrowed,
        narrowedResources: ["payroll:restricted"]
      ).errorCode,
      "delegation_scope_exceeded"
    )
    XCTAssertFalse(
      EnterpriseCollaborationValidator.validateDecision(
        delegation: delegation,
        decision: .reject,
        rejectionReason: ""
      ).valid
    )

    XCTAssertTrue(
      EnterpriseCollaborationValidator.validateOriginPreservingForward(
        parent: delegation,
        forwardOriginInitiatorUserId: "user-alice",
        forwardOriginOutcomeRef: "ent:e1:outcome:o1",
        forwardResources: ["ledger:q4"]
      ).valid
    )
    XCTAssertEqual(
      EnterpriseCollaborationValidator.validateOriginPreservingForward(
        parent: delegation,
        forwardOriginInitiatorUserId: "user-spoof",
        forwardOriginOutcomeRef: "ent:e1:outcome:o1",
        forwardResources: ["ledger:q4"]
      ).errorCode,
      "delegation_origin_mismatch"
    )
  }

  func testLateReceiptRemainsReadOnlyWithoutOverwritingLockedAcceptance() {
    let locked = makeDelegation(status: .verifiedAccepted, lockVersion: 2)
    XCTAssertTrue(locked.isAcceptanceLocked)
    let notice = EnterpriseLateReceiptNotice(
      type: "late_delivery",
      hubEventId: "evt-1",
      receivedAt: "2026-12-15T12:00:00Z",
      deliveryVersion: 2,
      currentAcceptanceLockVersion: 2,
      summary: "Late appendix after lock"
    )
    let once = EnterpriseCollaborationValidator.appendReadOnlyLateReceipt(
      delegation: locked,
      notice: notice
    )
    let twice = EnterpriseCollaborationValidator.appendReadOnlyLateReceipt(
      delegation: once,
      notice: notice
    )
    XCTAssertEqual(twice.status, .verifiedAccepted)
    XCTAssertEqual(twice.acceptanceLockVersion, 2)
    XCTAssertEqual(twice.lateReceiptNotices.count, 1)
  }

  func testTemplateSanitizationAndWorkflowReauthBlocking() {
    let item = EnterpriseTemplateCatalogItem(
      templateId: "tpl-1",
      templateKind: .outcomeWorkflow,
      title: "Monthly Close",
      summary: "Standardized close workflow",
      latestVersion: "1.1.0",
      capabilityHints: ["reasoning", "claude-opus", "browser"],
      roleSlots: [
        EnterpriseTemplateRoleSlot(slotKey: "lead", roleName: "Lead", collaborationMode: "self"),
        EnterpriseTemplateRoleSlot(
          slotKey: "peer",
          roleName: "Peer",
          collaborationMode: "cross_employee_delegation"
        ),
      ],
      requiredPlugins: [EnterpriseTemplatePluginReq(pluginId: "notion", scopeHint: "read")]
    ).sanitized()
    XCTAssertEqual(item.capabilityHints, ["reasoning", "browser"])
    XCTAssertTrue(item.canImport)
    XCTAssertFalse(
      EnterpriseTemplateCatalogItem(
        templateId: "tpl-2",
        templateKind: .enterpriseBot,
        title: "Revoked",
        summary: "Revoked",
        latestVersion: "1.0.0",
        status: .revoked
      ).canImport
    )

    let missing = EnterpriseCollaborationValidator.validateWorkflowReauth(
      draft: EnterpriseWorkflowReauthDraft(ownerId: "user-alice"),
      requiredSlots: item.roleSlots,
      requiredPlugins: item.requiredPlugins
    )
    XCTAssertFalse(missing.valid)
    XCTAssertEqual(missing.errorCode, "reauthorization_incomplete")
    XCTAssertTrue(missing.missingFields.contains("chargebackProjectId"))
    XCTAssertTrue(missing.missingFields.contains("environmentId"))
    XCTAssertTrue(missing.missingFields.contains("approvalConfirmed"))
    XCTAssertTrue(missing.missingFields.contains("roleSlot:peer"))
    XCTAssertTrue(missing.missingFields.contains("pluginGrant:notion"))

    let complete = EnterpriseCollaborationValidator.validateWorkflowReauth(
      draft: EnterpriseWorkflowReauthDraft(
        ownerId: "user-alice",
        chargebackProjectId: "dept-fin",
        environmentId: "cloud-std-1",
        roleAssignments: [
          EnterpriseWorkflowRoleAssignment(
            slotKey: "lead",
            assigneeType: "self_human",
            userId: "user-alice"
          ),
          EnterpriseWorkflowRoleAssignment(
            slotKey: "peer",
            assigneeType: "colleague_delegation",
            userId: "user-bob"
          ),
        ],
        pluginGrants: [EnterpriseWorkflowPluginGrant(pluginId: "notion", approved: true)],
        approvalConfirmed: true
      ),
      requiredSlots: item.roleSlots,
      requiredPlugins: item.requiredPlugins
    )
    XCTAssertTrue(complete.valid)
    XCTAssertTrue(complete.missingFields.isEmpty)
  }
}
