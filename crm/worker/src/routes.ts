/**
 * CRM /v1 dispatcher shared by the Node server and the Cloudflare Worker.
 * SQL and validators stay in crm/src. This file only routes.
 */
import type pg from 'pg';
import { verifyToken, assertAdmin, assertStaff, assertFinance, canSeeLocation, moneyReaches, statusShown, type Actor } from '../../src/auth.ts';
import { actorForRoute } from '../../src/money-schools.ts';
import { assertRouteAccess } from '../../src/staff-access.ts';
import { dispatchViewAs, startViewAs, viewAsToken } from '../../src/view-as.ts';
import { handleFamilyHolds, handleStaffFamilyHolds, isFamilyHoldPath, isStaffFamilyHoldPath } from '../../src/family-holds.ts';
import { featureOn } from '../../src/feature-flags.ts';
import { guardianFamilies, handleMemberPaymentMethods, isMemberPaymentMethodsPath } from '../../src/member-payment-methods.ts';
import { actorViewingAsFamily, viewAsFamilyDecision } from '../../src/parked-access.ts';
import { familyHouseholdActor } from '../../src/parent-identity.ts';
import { actorForFamilySelfService, familyScopedMemberList } from '../../src/portal-scope.ts';
import { CrmError } from '../../src/errors.ts';
import type { CimProfile, LeadRow, MemberRow } from '../../src/gymdesk.ts';
import { buildChargeProfileRequest, buildGetCustomerProfileRequest, getCustomerProfile, type SandboxProfile } from '../../src/authorize.ts';
import { curriculumForRank, presentLesson } from '../../src/curriculum.ts';
import { activeCycle } from '../../src/cycles.ts';
import { financialReport, financialsSummary, scopeAllowed, schoolsInScope } from '../../src/financials.ts';
import { howWeAreDoing } from '../../src/owner-numbers.ts';
import { liveFinancialsSummary } from '../../src/financials-live.ts';
import { handleGrowthHttp } from '../../src/growth-routes.ts';
import { handleQuickbooksHttp } from '../../src/qbo-export-routes.ts';
import { handleAccounting, isAccountingPath } from '../../src/accounting-export.ts';
import { handleReports, isReportsPath } from '../../src/reports.ts';
import { homeSummary, previewPaymentRetry } from '../../src/home.ts';
import { loadTuitionSource, normalizeMonths, scheduledTuitionReport, TuitionInputError } from '../../src/scheduled-tuition.ts';
import { quoteBooking, type PromoCode } from '../../src/pricing.ts';
import { PROGRAMS, ranksForProgram, resolveRank } from '../../src/ranks.ts';
import {
  getFamily, getMember, importMembers, importSchedule, importTasks, latestImport,
  listMembers, listShifts, listTasks, loadCatalog, loadRedemptions, recordRedemptions, savePromo,
} from '../../src/store.ts';
import { searchMembersForDesk } from '../../src/member-search.ts';
import { searchLeadsForDesk } from '../../src/lead-search.ts';
import {
  enrollFromLead,
  issueEnrollLink,
  publicEnrollComplete,
  publicEnrollPrefill,
  textEnrollLink,
} from '../../src/enroll-desk.ts';
import type { FirebaseTaskExport } from '../../src/tasks.ts';
import type { ScheduleExport } from '../../src/schedule.ts';
import { handlePlatform, isAuthedPlatformPath, isPublicPlatformPath } from '../../src/platform-api.ts';
import type { StagingHold, StagingWaiver } from '../../src/import-job.ts';
import { handleRankRefresh, handleBlackBeltCard, isRankRefreshPath, isBlackBeltPath } from '../../src/rank-refresh.ts';
import { handleBlackBeltList, isBlackBeltListPath } from '../../src/black-belt-progression.ts';
import { handleBlackBeltWrite, isBlackBeltWritePath } from '../../src/black-belt-tracker.ts';
import { handleMidtermRefresh, isMidtermRefreshPath } from '../../src/midterm-refresh.ts';
import { handleLegacyRefresh, handleLegacyRoster, isLegacyRefreshPath, isLegacyRosterPath } from '../../src/legacy-refresh.ts';
import { handleWave1, isPublicWave1Path, isStaffWave1Path } from '../../src/wave1-routes.ts';
import { handleLeadPage, isLeadPagePath } from '../../src/lead-routes.ts';
import { handleWave2, isStaffWave2Path, quoteProcessingFee } from '../../src/wave2-routes.ts';
import { handleClassScheduler, isClassSchedulerPath } from '../../src/class-scheduler-routes.ts';
import { handleClassSchedule, isClassSchedulePath } from '../../src/class-schedule.ts';
import { handleClassSession, isClassSessionPath } from '../../src/class-sessions.ts';
import { handleWaivers, isPublicWaiverPath, isWaiverPath } from '../../src/waiver-routes.ts';
import { handleMemberWaivers, isMemberWaiverPath } from '../../src/member-waivers.ts';
import { handleFamilyWaivers, isFamilyWaiverPath } from '../../src/waiver-easy.ts';
import { handleProShop, handleShop, isProShopPath, isPublicProShopPath, isPublicShopPath, isShopPath } from '../../src/pro-shop.ts';
import { handleSandboxOtp, handleSandboxSession } from '../../src/sandbox-auth.ts';
import { handleOutbound, isOutboundPath } from '../../src/outbound-routes.ts';
import { handleEmailPictures, isEmailPicturePath, isPictureUpload } from '../../src/email-picture-routes.ts';
import { handleStaffMessages, isStaffMessagePath } from '../../src/staff-messages.ts';
import { handleLeadMessages, isLeadMessagesPath } from '../../src/lead-messages.ts';
import { handleEventMessages, isEventMessagesPath } from '../../src/event-messages.ts';
import { handleNewsletters, isNewsletterImageUpload, isNewsletterPath as isNewsletterStudioPath } from '../../src/newsletter-studio.ts';
import { handleFamilyContacts, handleStaffContacts, isFamilyContactPath, isStaffContactPath } from '../../src/family-contacts.ts';
import { handleGuardianEdit, isGuardianEditPath } from '../../src/guardian-edit.ts';
import { handleFamilyProfile, isFamilyProfilePath } from '../../src/family-profile.ts';
import { handleMyReceipts, handleStaffReceipts, isMyReceiptsPath, isStaffReceiptsPath } from '../../src/tuition-receipts.ts';
import { handleDesk } from '../../src/desk.ts';
import { handleProductivity } from '../../src/productivity.ts';
import { handleStudio } from '../../src/studio-ops.ts';
import { isCamePath, markCame } from '../../src/auto-checkin.ts';
import { isWillNotCheckInPath, willNotCheckIn } from '../../src/auto-checkin-ahead.ts';
import { isCheckinPath, isUndoCheckinPath, recordCheckin, undoCheckin } from '../../src/door-checkin.ts';
import { bookClassSeat, cancelClassSeat, isBookingPath } from '../../src/booking-capacity.ts';
import { isAccountAdjustmentPath, isOldRefundPath, postAccountAdjustment, refuseOldRefund } from '../../src/refunds.ts';
import { handleOneOffCharge, isOneOffChargePath } from '../../src/one-off-charge.ts';
import { handleChargesToCheck, isChargesToCheckPath } from '../../src/charges-to-check.ts';
import { handlePaymentReceipt, isPaymentReceiptPath } from '../../src/sale-receipt.ts';
import { assertStaffFamilyScope, canSeeStatements } from '../../src/family-scope.ts';
import { followUpDepsFromEnv } from '../../src/payment-followup.ts';
import { handleFailedPayments, isFailedPaymentsPath } from '../../src/failed-payments.ts';
import { handleMemberSplit, handleSplits, isMemberSplitPath, isPublicSplitSetupPath, isSplitPath } from '../../src/split-routes.ts';
import { handlePublicSplitSetup } from '../../src/split-setup.ts';
import { handlePaymentRefund, isPaymentRefundPath } from '../../src/payment-refund.ts';
import { handleRefundBookings, isRefundBookingsPath } from '../../src/refund-bookings.ts';
import { handleGymdeskHistory, isGymdeskHistoryPath } from '../../src/gymdesk-history-report.ts';
import { handleTransactions, isTransactionsPath } from '../../src/transactions.ts';
import { handlePlanPayments, isPlanPaymentPath } from '../../src/plan-payments.ts';
import { handleUpgradeDues, isUpgradeDuesPath } from '../../src/upgrade-dues.ts';
import { handleUpgradePublic, isUpgradePublicPath } from '../../src/upgrade-public.ts';
import { handleUpgradePromos, isUpgradePromosPath } from '../../src/upgrade-promos.ts';
import { handleFamilyUpgrade, isFamilyUpgradePath } from '../../src/upgrade-family.ts';
import { handlePaymentTasks, isPaymentTasksPath } from '../../src/payment-tasks.ts';
import { handlePaymentControls, isPaymentControlsPath } from '../../src/payment-controls.ts';
import { sqlClaimStore } from '../../src/gateway-claim.ts';
import { ownCardExpired, ownCents, payerOf, payersOf, type PayerScope } from '../../src/payer-scope.ts';
import type { Queryable } from '../../src/payment-link.ts';
import { handleSchoolGates, isSchoolGatePath } from '../../src/charge-ledger.ts';
import { memberBillingSummary, payBalance } from '../../src/member-billing.ts';
import { handleJan1Amounts, isJan1AmountPath } from '../../src/jan1-amounts.ts';
import { handleTaxReceipts, isTaxReceiptPath } from '../../src/tax.ts';
import { handleRank, isRankPath } from '../../src/rank.ts';
import { attachPortalRanks } from '../../src/member-portal-rank.ts';
import { handleShadowRuns, isShadowBillingPath } from '../../src/shadow-billing.ts';
import { handleDailyRecurringBilling, isDailyRecurringBillingPath } from '../../src/daily-recurring-billing.ts';
import { handleBillingActions, isBillingActionPath } from '../../src/billing-actions.ts';
import { handleTuitionCredits, isTuitionCreditPath } from '../../src/tuition-credit-routes.ts';
import { handleParallelReconcile, isParallelReconcilePath } from '../../src/parallel-reconcile.ts';
import { handleQboParallel, isQboParallelPath } from '../../src/qbo-parallel.ts';
import { handleWaiverCoverage, isWaiverCoveragePath } from '../../src/waiver-coverage.ts';
import { handleRetention, isRetentionPath } from '../../src/retention-report.ts';
import { handleMembersPipeline, isMembersPipelinePath } from '../../src/members-pipeline.ts';
import { handleTimeclock, isTimeclockPath } from '../../src/timeclock.ts';
import { handlePayroll, isPayrollPath } from '../../src/payroll.ts';
import { handleConversionEnroll, isConversionEnrollPath } from '../../src/conversion-enroll.ts';
import { handleFamilyEnroll, isFamilyEnrollPath } from '../../src/family-enroll.ts';
import { handleAchievements, isAchievementPath } from '../../src/achievements.ts';
import { handleLifeLinks, isLifeLinkPath } from '../../src/lifelinks.ts';
import { handleFamilyReferrals, isFamilyReferralPath, isPublicReferralLinkPath, publicReferralLink } from '../../src/family-referral-routes.ts';
import { handleEnrollHousehold, isEnrollHouseholdPath } from '../../src/enroll-household.ts';
import { handleFirstClassPublic, handleFirstClassStaff, isFirstClassStaffPath, isPublicFirstClassPath } from '../../src/first-class-routes.ts';
import { handleGnAsk, isGnAskPath } from '../../src/gn-ask.ts';
import { handleWebName, isWebNamePath } from '../../src/web-names.ts';
import { handleAdpPublic, isAdpPublicPath } from '../../src/program-applications.ts';
import { handleWebRequests, isWebRequestPath } from '../../src/web-requests.ts';
import { handleMemberAnswer, isMemberAnswerPath } from '../../src/member-answers.ts';
import { handleMemberAutomations, isMemberAutomationPath } from '../../src/member-automations-desk.ts';
import { handleMembershipLifecycle, isMembershipLifecyclePath } from '../../src/membership-lifecycle.ts';
import { handleHoldCancelStaff, handlePublicHoldCancel, isHoldCancelStaffPath, isPublicHoldCancelPath } from '../../src/scheduled-cancel.ts';
import { asDay, chicagoToday } from '../../src/dates.ts';
import { handlePlanCatalog, isPlanCatalogPath } from '../../src/plan-catalog.ts';
import { handleAdminSettings, isAdminSettingsPath } from '../../src/admin-settings.ts';
import { handleDiscounts, isDiscountPath } from '../../src/discounts.ts';
import { handleReferrals, isReferralPath } from '../../src/referrals.ts';
import { handleHqSummary, isHqSummaryPath } from '../../src/hq-kpis.ts';
import { handleAudience, isAudiencePath } from '../../src/audience.ts';
import { handleMemberGroups, isMemberGroupsPath } from '../../src/member-groups.ts';
import { handleBulkAction, isBulkActionPath } from '../../src/bulk-actions.ts';
import { handleReviewRequests, isReviewRequestsPath } from '../../src/review-requests.ts';
import { handleReviewAutomation, isReviewAutomationPath } from '../../src/review-automation.ts';
import { handleIncidents, isIncidentsPath } from '../../src/incidents.ts';
import { handleHouseholdDiscounts, isHouseholdDiscountsPath } from '../../src/household-discount-rules.ts';
import { handleSchoolSettings, isSchoolSettingsPath } from '../../src/school-settings.ts';
import { handleClassAccessSettings, isClassAccessSettingsPath } from '../../src/class-access-settings.ts';
import { handleGiftcards, isGiftcardsPath } from '../../src/giftcards-store.ts';
import { handleCardUpdateLinks, handlePublicCardUpdate, isCardUpdateLinksPath, isPublicCardUpdatePath } from '../../src/card-update-links.ts';
import { handleCardRescue, handlePublicCardRescue, isCardRescuePath, isPublicCardRescuePath } from '../../src/card-rescue.ts';
import { handleGeoStudents, isGeoStudentsPath } from '../../src/geo-students.ts';
import { handleFunnel, isFunnelPath } from '../../src/conversion-funnel.ts';
import { handleCalendarScan, isCalendarScanPath } from '../../src/automation-calendar-scan.ts';
import { handleClassReminderScan, isClassReminderRunPath, isClassReminderScanPath } from '../../src/class-reminders.ts';
import { handleFacebookLead, isFacebookLeadsPath } from '../../src/facebook-leads.ts';
import { handleAdsIntake, handleAdsStaff, handleGoogleAdsWebhook, isAdsIntakePath, isAdsStaffPath, isGoogleAdsWebhookPath } from '../../src/ads-leads.ts';
import { handleGymdeskImport, isGymdeskImportPath } from '../../src/gymdesk-import.ts';
import { handleGymdeskClassImport, isGymdeskClassImportPath } from '../../src/gymdesk-class-import.ts';
import { handleGymdeskHistoryImport, isGymdeskHistoryImportPath } from '../../src/gymdesk-history-import.ts';
import { handleRosterAlerts, isRosterAlertsPath } from '../../src/roster-alerts.ts';
import { handleRetentionRadar, isRetentionRadarPath } from '../../src/retention-radar.ts';
import { handleContent, isContentPath } from '../../src/content-library.ts';
import { handleTestingEvents, isTestingEventsPath } from '../../src/belt-testing.ts';
import { handleTestingPromotions, isTestingPromotionsPath } from '../../src/testing-promote.ts';
import { handleConciergeConfig, handleConciergeHandle, isConciergeConfigPath, isConciergeHandlePath } from '../../src/concierge.ts';
import { handlePaymentMethods, handleInstallmentPlans, isPaymentMethodsPath, isInstallmentPlansPath } from '../../src/flexible-payments.ts';
import { saleClaimStore } from '../../src/earlier-charge.ts';
import { handlePosCharge, isPosChargePath } from '../../src/pos-charge.ts';
import { handleManualPayment, isManualPaymentPath } from '../../src/manual-payment.ts';
import { handleShopPromos, isShopPromosPath } from '../../src/shop-promos.ts';
import { promoteFirstCheckinAnchor } from '../../src/first-checkin-anchor.ts';
import { handleGrowth } from '../../src/growth-desk.ts';
import { handleCrossBrandEvents, sampleStudioEvents } from '../../src/cross-brand-events.ts';
import { handleEventsImport, isEventsImportPath } from '../../src/events-import.ts';
import { handleEventsAdmin, isEventsAdminPath } from '../../src/events-admin.ts';
import { handleLessonAlerts, isLessonAlertPath } from '../../src/lesson-alert-admin.ts';
import { handlePrivateLessonsAdmin, isPrivateLessonsAdminPath } from '../../src/private-lessons-admin.ts';
import { handleLessonDesk, handleLessonPhoto, isLessonDeskPath, isLessonPhotoPath, isLessonPhotoUpload } from '../../src/private-lesson-desk.ts';
import { handleEventRegistration, isEventRegistrationPath } from '../../src/event-registration-staff.ts';
import { handleTournament, isTournamentPath } from '../../src/tournament-staff.ts';
import { handleRankEvents, isRankEventPath } from '../../src/rank-events.ts';
import { handleEventsPublic, listMemberSiteEvents } from '../../src/events-public.ts';
import { deskVitals, isDeskVitalsPath } from '../../src/desk-vitals.ts';
import { classList, isClassListPath } from '../../src/class-list.ts';
import { isPriceSheetPath, priceSheet } from '../../src/price-sheet.ts';
import { handleExtendClasses, isExtendClassesPath } from '../../src/extend-classes.ts';
import { isMembersListPath, membersList } from '../../src/members-list.ts';
import { handleDeskLive, isDeskLivePath } from '../../src/desk-live.ts';
import { isStaffMePath, staffMe } from '../../src/staff-me.ts';
import { handlePublicEvents } from '../../src/event-links.ts';
import { handleFamilyGroups, isFamilyGroupsPath } from '../../src/family-group-join.ts';
import { handleCampRegistration, isCampRegistrationPath } from '../../src/camp-registration.ts';
import { handleFamilyBooking, isFamilyBookingPath } from '../../src/family-booking.ts';
import { handleFamilyCustom, isFamilyCustomPath } from '../../src/shop-custom-pay.ts';
import { handleFamilyShopOrders, handleStaffAppOrders, isFamilyShopOrdersPath, isStaffAppOrdersPath } from '../../src/shop-app-orders.ts';
import { handleFamilyPicks, isFamilyPicksPath } from '../../src/shop-picks.ts';
import { handlePartyRsvp, isPartyBookingPath, isStaffPartyListPath, listStaffPartyBookings } from '../../src/parties.ts';
import { handlePartyBook } from '../../src/party-book.ts';
import { handlePartyStaff } from '../../src/party-staff.ts';
import { CAMP_BASE, handleCampBook } from '../../src/gn-book.ts';
import { AFTER_SCHOOL_BASE, handleAfterSchoolPublic } from '../../src/after-school-public.ts';
import { handleGoNinja } from '../../src/gn-routes.ts';
import { handlePublicJoin, isPublicJoinPath } from '../../src/join-pages.ts';
import { handlePublicEnrollPlans, isPublicEnrollPlansPath, handlePublicEnroll, isPublicEnrollPath } from '../../src/public-enroll.ts';
import {
  handlePublicEnrollAccept,
  handlePublicEnrollCheckout,
  handlePublicEnrollQuote,
  isPublicEnrollAcceptPath,
  isPublicEnrollCheckoutPath,
  isPublicEnrollQuotePath,
  handlePublicEnrollWaiver,
  isPublicEnrollWaiverPath,
  handleOnlineEnrollFinish,
  isOnlineEnrollFinishPath,
} from '../../src/public-enroll-checkout.ts';
import { handleFinanceSnapshot, handleWebsiteHandoff, isFinanceSnapshotPath, isWebsiteHandoffPath } from '../../src/website-handoff.ts';
import { handleMemberMedia, isMemberMediaPath, isRawPhotoUpload } from '../../src/photos.ts';
import { handleProfileEdit, isProfilePath, profileFlags } from '../../src/profile-routes.ts';
import { handleAuthnetWebhook, isAuthnetWebhookPath } from '../../src/authnet-webhook.ts';
import { handleFacebookWebhook, isFacebookWebhookPath } from '../../src/facebook-webhook.ts';
import { handleSocial, handleSocialCallback, isSocialCallbackPath, isSocialPath } from '../../src/social-posts.ts';
import {
  handleGrokAtaCallback,
  handleGrokAtaStaff,
  isGrokAtaCallbackPath,
  isGrokAtaStaffPath,
} from '../../src/grok-ata.ts';
import { handleConversations, isConversationPath } from '../../src/conversations.ts';
import { handleMessagePeople, isMessagePeoplePath } from '../../src/message-people.ts';
import { authenticateBot, looksLikeBotToken } from '../../src/bot-auth.ts';
import { handleCrmFlags, handleOwnerBots, isCrmFlagsPath, isOwnerBotPath } from '../../src/bot-admin.ts';
import { handleBotRoutes, isBotPath, refuseBotOnStaffRoute } from '../../src/bot-routes.ts';
import { handleBotNewsletters, isBotNewsletterImageUpload, isBotNewsletterPath } from '../../src/newsletter-bot.ts';
import { handleOwnerPartyReview, handlePartyConcierge, isOwnerPartyReviewPath, isPartyConciergePath } from '../../src/party-concierge.ts';
import { handleNewsletter, isNewsletterPath as isHtmlNewsletterPath } from '../../src/html-newsletter.ts';
import { handleParticipants, isParticipantPath } from '../../src/participant-mail.ts';
import { handleSessionCopy, isSessionCopyPath } from '../../src/session-copy.ts';
import { handleEmailInbound, isEmailInboundPath, type SvixHeaders } from '../../src/email-inbound.ts';
import { handleTwilioInbound, isTwilioInboundPath } from '../../src/sms-inbound.ts';
import { handleUnsubscribe, isUnsubscribePath } from '../../src/unsubscribe.ts';
import { handleFamilyCalendar, isFamilyCalendarPath } from '../../src/family-calendar.ts';
import { handleFamilyLinks, handleStaffFamilyRequests, isFamilyLinksPath, isStaffFamilyRequestsPath } from '../../src/family-links.ts';
import { handleFamilyEmail, isFamilyEmailPath, noteFirstSignIn } from '../../src/family-logins.ts';
import { handleMyMessages, isMyMessagesPath } from '../../src/message-choices.ts';
import type { SqlPool } from '../../src/query.ts';
import { clientMessage, redactText } from './redact.ts';

export type DispatchResult = { status: number; body: unknown; text?: string; contentType?: string; bytes?: Uint8Array; headers?: Record<string, string> };

export type CrmRuntimeEnv = {
  AUTHORIZENET_MODE?: string;
  AUTHORIZENET_LIVE?: string;
  /** Sandbox credentials. Supplied at runtime as secrets; never committed. Charges stay gated off without them. */
  AUTHORIZENET_API_LOGIN_ID?: string;
  AUTHORIZENET_TRANSACTION_KEY?: string;
  /** Inbound-webhook Signature Key. Absent → the webhook route is disabled (404). */
  AUTHORIZENET_WEBHOOK_SIGNATURE_KEY?: string;
  BILLING_CHARGES_ENABLED?: string;
  /** POS cart charge gate. A POS charge also needs BILLING_CHARGES_ENABLED. */
  POS_CHARGES_ENABLED?: string;
  /** Recording a cash/check payment. Off ('0') returns a priced draft and writes
   *  nothing. On records a manual_payments row. Record-only: never charges a card,
   *  never calls a processor, and does NOT need BILLING_CHARGES_ENABLED. */
  MANUAL_PAYMENTS_ENABLED?: string;
  /** One automatic retry this many days after a decline, then staff follow-up. Default 3d. */
  BILLING_DECLINE_RETRY_DELAY?: string;
  /** Configurable retries when PAYMENT_DUNNING_ENABLED is 1. Default 3,7. */
  BILLING_RETRY_DAYS?: string;
  /** Which declines email the family. Default first,final. */
  BILLING_NOTICE_ON?: string;
  PAYMENT_RECEIPTS_ENABLED?: string;
  PAYMENT_DECLINE_NOTICES_ENABLED?: string;
  PAYMENT_DECLINE_SMS_ENABLED?: string;
  PAYMENT_DUNNING_ENABLED?: string;
  STAFF_REFUNDS_ENABLED?: string;
  RECEIPT_LOGO_URL_LVLUP?: string;
  RECEIPT_LOGO_URL_GONINJA?: string;
  BILLING_CHARGE_SINK?: string;
  QBO_ENABLED?: string;
  QBO_SYNC_ENABLED?: string;
  AUTOMATION_DELIVERY_ENABLED?: string;
  PUSH_DELIVERY_ENABLED?: string;
  WEBHOOK_DELIVERY_ENABLED?: string;
  PRODUCTIVITY_ENABLED?: string;
  EVENT_PUBLIC_BOOKING_ENABLED?: string;
  PARTY_RSVP_ENABLED?: string;
  PARTY_HOST_VIEW_DAYS?: string;
  /** Booking a Go Ninja birthday party on the website. A location also needs its own switch,
   *  party_settings.booking_on, which an owner turns on from the party board. */
  PARTY_BOOKING_ENABLED?: string;
  /** Public per-school "join" landing pages: a cold web prospect becomes a lead. Off ('0')
   *  validates + echoes and writes no lead; on records the lead (source 'join_page'). */
  JOIN_PAGES_ENABLED?: string;
  /** Public post-trial ENROLL on the join pages. Off ('0') returns the quote/preview and
   *  writes nothing; on creates a member + membership from the person's own attended trial
   *  and sandbox-vaults the card. Never charges; the live gateway is always refused. */
  PUBLIC_ENROLL_ENABLED?: string;
  /** Public membership checkout with Accept.js. The switch is crm_feature_flags.public_enroll_checkout, default off. Charging still needs BILLING_CHARGES_ENABLED and the school's gateway mode. */
  /** Public class grid for lvlupma.com/schedule. Off returns hours only. */
  PUBLIC_SCHEDULE_ENABLED?: string;
  /** Printable Go Ninja class list. Off returns the unpublished payload. */
  PUBLIC_PRINT_SCHEDULE_ENABLED?: string;
  /** Shop and prepaid catalog checkout. Off quotes and does not call Authorize.net.
   *  On submits only to the sandbox host. */
  PUBLIC_SHOP_ENABLED?: string;
  /** Members-page birthday widgets (gyms D8gKq and leQdd). */
  PUBLIC_PARTY_WIDGET_ENABLED?: string;
  /** Crosswalk from a GymDesk s= session id to an /events/{slug} path. */
  PUBLIC_SESSION_LINKS_ENABLED?: string;
  /** Member contact form. Off echoes and writes nothing. */
  PUBLIC_CONTACT_ENABLED?: string;
  /** Zapier and roster-import feed. Off accepts a valid token and writes nothing. */
  ROSTER_FEED_ENABLED?: string;
  /** Finance staff snapshot that can replace finance/gymdesk. Off returns null amounts. */
  FINANCE_SNAPSHOT_ENABLED?: string;
  /** Go Ninja member login. Off does not issue a sandbox code or a session. */
  GONINJA_MEMBER_LOGIN_ENABLED?: string;
  /** Party playbook roster line. Off returns an empty line. */
  PARTY_PLAYBOOK_ROSTER_ENABLED?: string;
  /** Shared secret for the roster feed. A secret, never set in wrangler.jsonc. */
  ROSTER_FEED_TOKEN?: string;
  /** Public-endpoint hardening (public-guard): Cloudflare Turnstile secret (a SECRET, not set
   *  in wrangler) — when present, the public join/enroll POSTs require a valid CAPTCHA token.
   *  The rate-limit knobs have safe defaults. */
  TURNSTILE_SECRET?: string;
  PUBLIC_RATE_LIMIT?: string;
  PUBLIC_RATE_WINDOW_SEC?: string;
  /** Go Ninja public camp-registration COMPLETION (camp-registration). Off ('0') ships
   *  the complete step dark: it returns {disabled:true}, writes nothing, and can never
   *  charge. Listing weeks, pricing a cart, starting a pending registration, the ICS,
   *  and the receipt payload stay available. Payment is always a PREVIEW / no-charge
   *  intent — no row in this feature can record a settled charge. */
  CAMP_REGISTRATION_ENABLED?: string;
  WAIVER_ENFORCEMENT_ENABLED?: string;
  /** Persist signed waivers (as dry_run=true preview rows) to waiver_signatures.
   *  Off ('0') keeps signing a no-op mirror; nothing is written. These rows are
   *  never binding — the table's dry_run guard stays, and enforcement stays off. */
  WAIVER_SIGN_PERSIST_ENABLED?: string;
  /** Write legally binding waiver rows (waiver_signed_records, dry_run=false)
   *  and accept imported GymDesk PDF archive keys. Off ('0') keeps signing a
   *  preview. Enforcement stays a separate flag and stays off. */
  WAIVER_BINDING_ENABLED?: string;
  PROFILE_EDIT_ENABLED?: string;
  MEMBER_SELF_EDIT_ENABLED?: string;
  /** Live door check-in capture (ops-checkin). Off ('0') ships the recorder dark:
   *  the route returns disabled and writes nothing. Attendance-only; never charges. */
  CHECKIN_ENABLED?: string;
  /** Live booking & capacity enforcement (ops-booking). Off ('0') ships the
   *  self-service booking/cancel path dark: the route returns disabled and reads
   *  and writes nothing. Scheduling-only; a reserved or waitlisted seat never charges. */
  BOOKING_ENABLED?: string;
  /** Class schedule BUILDER writes (schedule-builder). Off ('0') ships the builder
   *  dark: create/update/publish validate and report what WOULD be written but persist
   *  no class_templates and materialize no class_sessions. Listing templates is always
   *  live. Scheduling-only; never charges or sends. */
  SCHEDULE_BUILDER_ENABLED?: string;
  /** Members pipeline WRITE transitions (members-pipeline). Off ('0') ships the
   *  staff pipeline board read-only: GET /v1/members/pipeline still lists leads,
   *  trials, and members with counts, but every transition (book-trial, convert,
   *  hold, resume, cancel, reactivate) returns disabled and writes nothing. No
   *  transition ever charges a card or touches billing. */
  MEMBERS_PIPELINE_WRITE_ENABLED?: string;
  /** Bulk member actions + member-group writes (bulk-member-actions). Off ('0', default)
   *  ships the whole feature preview-only: member_groups CRUD writes are disabled, and the
   *  bulk-action dispatcher (POST /v1/members/bulk-action) RESOLVES the selected set and
   *  returns a per-member PREVIEW + counts but performs NO send, NO hold, NO cancel, and
   *  NO group mutation. Beneath it each action keeps its own gate (email/sms stay dry-run
   *  behind AUTOMATION_DELIVERY_ENABLED; hold/cancel stay behind
   *  MEMBERS_PIPELINE_WRITE_ENABLED). Nothing here ever charges a card. */
  BULK_ACTIONS_ENABLED?: string;
  /** CRM time-clock punch WRITES (timeclock). Off ('0', default) ships the clock
   *  read-only: GET /v1/timeclock/status and /timesheet still compute from
   *  whatever punch rows exist, but POST clock-in / clock-out / punch correction
   *  return disabled and write nothing. This is the CRM's OWN clock, separate
   *  from the dashboard's Firebase ceo/timeclock. A punch is a worked-time
   *  record; nothing here ever charges a card or touches billing. */
  TIMECLOCK_ENABLED?: string;
  /** CRM payroll WRITES (payroll). Off ('0', default) ships payroll read-only:
   *  GET /v1/payroll/rates, /run and /run.csv still compute gross from the time
   *  clock's punch rows × each staff member's effective-dated hourly rate, but
   *  PUT /v1/payroll/rates (rate edits) and POST /v1/payroll/run (persisting a
   *  run) return disabled and write nothing. Payroll is a RECORD + CALCULATION +
   *  EXPORT only — it never moves money, has no payout rail, and every response
   *  carries paid:false / charged:false. Admin/finance scoped. */
  PAYROLL_ENABLED?: string;
  /** Trial conversion -> plan selection + billing setup (conversion-enroll). Off
   *  ('0', default) records the chosen plan + a billing INTENT and creates the member
   *  on convert-with-plan / self-serve convert, but the membership carries NO scheduled
   *  draft (next_bill_on null) and the intent stays 'recorded', so nothing downstream
   *  can draft it. On ('1') marks the intent 'active' and schedules a first draft date —
   *  which the gated billing engine would draft ONLY while BILLING_CHARGES_ENABLED is
   *  separately on. This flow NEVER charges a card, NEVER calls the gateway, and refuses
   *  to run against a live gateway. */
  CONVERSION_BILLING_ENABLED?: string;
  /** Plan-catalog admin WRITES (plan-catalog). Off ('0', default) ships the catalog
   *  editor dark: GET /v1/plan-catalog/plans and /addons still list the membership
   *  plans and team / membership add-ons (staff-scoped), but every write
   *  (create / edit / activate / delete) returns disabled and persists NOTHING.
   *  WRITES are admin-only regardless of the flag. Editing the catalog NEVER charges
   *  a card, calls a gateway, or schedules a draft — it is a record operation only. */
  PLAN_CATALOG_WRITE_ENABLED?: string;
  /** Admin / Settings WRITES (admin-settings). Off ('0', default) ships the settings
   *  console dark: GET /v1/admin/staff, /admin/locations, /admin/programs, and the
   *  sample /admin/bookings and /admin/membership reads still work (admin-only),
   *  but every write returns disabled and persists NOTHING. Booking and membership
   *  patches are not stored even when this flag is on. All admin-settings endpoints
   *  are admin-only regardless of the flag. Nothing here charges a card or calls a
   *  gateway — a record operation only. */
  ADMIN_SETTINGS_WRITE_ENABLED?: string;
  /** Look up staff_users switches after a Firebase token verifies. Off ('0')
   *  keeps the signed crm claim as the authority. On ('1') a staff_users row
   *  replaces that claim. Parked allowlist admins still win first. */
  STAFF_ACCESS_LOOKUP_ENABLED?: string;
  /** Today revenue and headcount from CRM invoices and memberships. Off keeps the sample chart. */
  CRM_VITALS_ENABLED?: string;
  /** Published-event list for the members site. Off returns an empty list and does not replace the old calendar. */
  EVENTS_PUBLIC_LIST_ENABLED?: string;
  /** Membership lifecycle: date-ranged FREEZE / PAUSE (auto-resume) + program /
   *  location / plan TRANSFER (membership-lifecycle). Off ('0', default) ships the
   *  write path dark: freeze / resume / transfer return disabled and persist
   *  NOTHING; reads (a membership's freezes / transfers) stay available. A freeze
   *  SUSPENDS the gated billing engine's scheduled drafts (via an 'active' holds
   *  row) and resumes after the window; nothing here charges a card, calls the
   *  gateway, writes an invoice, or moves money. */
  MEMBERSHIP_LIFECYCLE_ENABLED?: string;
  /** CRM hold/cancel form path and future-dated cancel writes. Off ('0', default)
   *  leaves the live form on Firebase: every write returns disabled and persists
   *  nothing. Reads of an already-stored schedule stay available. Nothing here
   *  charges a card, calls a gateway, or writes an invoice. */
  HOLD_CANCEL_CRM_ENABLED?: string;
  HOLD_CANCEL_NOTICE_DAYS?: string;
  HOLD_CANCEL_NOTICE_ANCHOR?: string;
  HOLD_CANCEL_HOLD_DAYS_EXTEND?: string;
  HOLD_CANCEL_PRORATE_FINAL?: string;
  /** Member self-service rank correction (member rank & belt system). Off ('0')
   *  ships the write path dark: the self-report and instructor-confirm endpoints
   *  return disabled and write nothing. Reads stay available. Rank is a record;
   *  nothing here ever charges. */
  RANK_SELF_SERVICE_ENABLED?: string;
  /** Grok social-posting pipeline (social-posts). Off ('0', default) ships the whole
   *  pipeline dark: a staff upload is recorded, but dispatch-for-edit only QUEUES a
   *  signed Grok job (no outbound call) and an approval stops at `approved` — nothing
   *  is dispatched to Grok and nothing is posted to any social network. The CRM code
   *  imports no HTTP/social client on this path, so an external host is unreachable
   *  regardless of the flag. The Grok agent and real posting are out of scope. */
  SOCIAL_POSTING_ENABLED?: string;
  /** HMAC key the Grok edit job is signed with and the inbound Grok callback is
   *  verified against (a `wrangler secret`). Absent → the callback route is 404. */
  SOCIAL_GROK_SIGNING_KEY?: string;
  /** Grokbot -> ATA belt-testing promotion hook (grok-ata). Off ('0') ships the
   *  emit path dark for OUTBOUND: POST /v1/grok-ata/promote still RECORDS a signed
   *  job as `queued` (and GET .../jobs/:id reads it), but NO dispatch leaves the
   *  Worker — the module imports no HTTP client, so atamartialarts.com or any other
   *  host is unreachable while off. A job is a record; nothing here charges. */
  GROK_ATA_ENABLED?: string;
  /** Unified discount engine (discounts). Off ('0') surfaces discountsEnabled:false on
   *  every response; resolution/preview math runs regardless and never charges. */
  DISCOUNTS_ENABLED?: string;
  /** Referral feature (referrals). Off ('0') keeps everything preview/record-only:
   *  invites record but never deliver, hooks schedule/release but never charge or credit. */
  REFERRAL_ENABLED?: string;
  /** Google-review request campaigns (review-requests). Off ('0', default) ships the
   *  feature dark: setting a per-location review link returns disabled, and creating a
   *  campaign RESOLVES the scoped audience, builds each member's ask with THEIR location's
   *  review link (honoring consent/suppressions), and RECORDS the campaign + per-recipient
   *  rows as a PREVIEW — it SENDS/QUEUES NOTHING. A real send needs this AND
   *  AUTOMATION_DELIVERY_ENABLED on plus a send loop this build does not ship; the module
   *  imports no send client, so nothing can leave the Worker regardless. Reads (links,
   *  campaign status) stay available. Nothing here ever charges a card. */
  REVIEW_REQUESTS_ENABLED?: string;
  /** Incident reports (incidents). Off ('0', default) ships the WRITE path dark: logging
   *  an incident against a member, updating its follow-up status / guardian-notified flag,
   *  and adding a follow-up note return { disabled: true } and persist NOTHING. Reads (an
   *  incident, a member's incidents, a location's incidents) stay available. Staff/admin
   *  only; every read/write is scoped to the actor's locations through the shared member
   *  loader. An incident is a record — nothing here charges a card, calls a gateway, or
   *  sends a message; the guardian-notified flag is a RECORD only. */
  INCIDENTS_ENABLED?: string;
  HOUSEHOLD_DISCOUNTS_ENABLED?: string;
  GIFT_CARDS_ENABLED?: string;
  CARD_UPDATE_LINKS_ENABLED?: string;
  CARD_ON_FILE_ENABLED?: string;
  INSTALLMENTS_ENABLED?: string;
  PROMO_CODES_ENABLED?: string;
  FB_LEADS_ENABLED?: string;
  /** Facebook app secret — the HMAC key for the Lead Ads webhook. Without it the webhook
   *  is disabled (404). A secret (name ends in _SECRET), never in wrangler.jsonc. */
  FB_APP_SECRET?: string;
  /** Facebook webhook subscription verify token (the GET handshake). A secret. */
  FB_WEBHOOK_VERIFY_TOKEN?: string;
  /** Ads lead writes. Off writes nothing. Graph, Slack, and conversion uploads stay off
   *  on their own flags even when this is on. */
  ADS_INTAKE_ENABLED?: string;
  META_GRAPH_FETCH_ENABLED?: string;
  ADS_SLACK_ENABLED?: string;
  ADS_CONVERSIONS_ENABLED?: string;
  META_CAPI_ENABLED?: string;
  GOOGLE_ADS_UPLOAD_ENABLED?: string;
  ADS_SETTINGS_WRITE_ENABLED?: string;
  ADS_AUTOMATION_ENROLL_ENABLED?: string;
  /** Page token for Graph leadgen reads. A secret. */
  META_PAGE_ACCESS_TOKEN?: string;
  /** JSON map of page id to page token, when one token does not cover every page. A secret. */
  META_PAGE_TOKENS?: string;
  /** Meta Conversions API token. A secret. */
  META_CAPI_ACCESS_TOKEN?: string;
  /** Google Ads lead-form webhook key (`google_key`). A secret. */
  GOOGLE_ADS_WEBHOOK_KEY?: string;
  /** Google Ads API bearer token for offline conversions. A secret. */
  GOOGLE_ADS_ACCESS_TOKEN?: string;
  /** Google Ads developer token. A secret. */
  GOOGLE_ADS_DEVELOPER_TOKEN?: string;
  /** Optional MCC login customer id. Not a secret. Unset in wrangler.jsonc. */
  GOOGLE_ADS_LOGIN_CUSTOMER_ID?: string;
  /** Shared secret for POST /v1/integrations/ads/intake (Zapier or a website form). */
  ADS_INTAKE_TOKEN?: string;
  /** Slack incoming webhook for a new ad lead. A secret. */
  SLACK_ADS_WEBHOOK_SECRET?: string;
  GYMDESK_IMPORT_ENABLED?: string;
  CONTENT_LIBRARY_ENABLED?: string;
  BELT_TESTING_ENABLED?: string;
  CONCIERGE_ENABLED?: string;
  /** Staff Add/Edit/Delete Event persistence (events-admin). Off ('0', default) keeps
   *  the create/edit/delete path a PREVIEW: it validates + maps the dashboard form and
   *  returns the event, but persists NOTHING. On ('1') it INSERTs/UPDATEs/DELETEs the
   *  events table. Listing/reads stay available either way. An event is a record;
   *  nothing on this path ever registers a member or charges a card. */
  EVENTS_WRITE_ENABLED?: string;
  /** Staff event roster writes (event-registration-staff). Off ('0', default) keeps
   *  register/cancel/move a PREVIEW: validate + price the request (incl. the POS charge
   *  line a paid spot would create) and persist NOTHING. On ('1') it INSERTs/UPDATEs
   *  event_registrations and keeps events.registered in step. A move updates event_id
   *  on the same row and does not charge or refund. The roster READ stays available
   *  either way. Nothing here charges a card. */
  EVENT_REGISTRATION_ENABLED?: string;
  /** Rank-advancement and tournament credit writes. Off ('0', default) saves
   *  nothing. On ('1') POST /v1/rank-events/results records who came and promotes
   *  them through promote.ts. Nothing here charges. */
  RANK_EVENT_APPLY_ENABLED?: string;
  /** Rank and midterm refresh. Off unless this is exactly "1". Not set in wrangler. */
  RANK_REFRESH_ENABLED?: string;
  /** Derived from the database URL by the worker adapter. Not a wrangler var. */
  CRM_PROJECT_REF?: string;
  /** HMAC signing secret for the emitted Grok/ATA job and the inbound status
   *  callback. Absent → emit is unconfigured (503) and the callback route is
   *  disabled (404). Secret: redacted (name ends in SECRET), never echoed. */
  GROK_ATA_SIGNING_SECRET?: string;
  WATCHLIST_WEBHOOK_SECRET?: string;
  /** Transactional email (receipts, notices, confirmations, staff codes). Default off. */
  EMAIL_DELIVERY_ENABLED?: string;
  /** Transactional SMS. Default off. Separate from the journey automation flag. */
  SMS_DELIVERY_ENABLED?: string;
  /** `live` delivers past the allowlist. `redirect` rewrites every recipient. Unset or `test` is restricted. */
  OUTBOUND_MODE?: string;
  /** Comma-separated emails and phones that may receive mail while restricted. Empty denies all. Not the admin login list. */
  OUTBOUND_ALLOWED_RECIPIENTS?: string;
  OUTBOUND_REDIRECT_EMAIL?: string;
  OUTBOUND_REDIRECT_PHONE?: string;
  /** Quiet-hours window for member SMS, America/Chicago. Defaults 21:00 and 08:00. */
  QUIET_HOURS_START?: string;
  QUIET_HOURS_END?: string;
  /** Resend email provider. The API key is a secret (`wrangler secret put`); the
   *  from-addresses are non-secret verified-identity config. Email delivery is
   *  still gated off by EMAIL_DELIVERY_ENABLED until a domain is verified. */
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  RESEND_FROM_LVLUP?: string;
  RESEND_FROM_GONINJA?: string;
  /** Twilio SMS provider. The Auth Token is a secret (`wrangler secret put`); the
   *  Account SID, Messaging Service SID, and from-numbers are non-secret config.
   *  SMS delivery is still gated off by AUTOMATION_DELIVERY_ENABLED until a number
   *  is linked and a test SMS passes. (TWILIO_AUTH_TOKEN is redacted — name ends in
   *  TOKEN.) */
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  /** LVLUP Messaging Service for waunakee, eastmad, verona, and deforest. Empty sends nothing for that brand unless the shared SID is set. */
  TWILIO_MESSAGING_SERVICE_LVLUP?: string;
  /** Go Ninja Messaging Service for goninjaW and goninjaV. Empty uses the shared SID, then fails closed. */
  TWILIO_MESSAGING_SERVICE_GONINJA?: string;
  /** Shared Messaging Service. Fallback when a brand var is unset. */
  TWILIO_MESSAGING_SERVICE_SID?: string;
  TWILIO_FROM_LVLUP?: string;
  TWILIO_FROM_GONINJA?: string;
  /** Inbound Twilio SMS webhook (STOP/START/HELP). The route is disabled (404)
   *  without TWILIO_AUTH_TOKEN (reused as the X-Twilio-Signature key). The optional
   *  signing-URL override pins the exact URL Twilio signs behind a proxy. */
  TWILIO_INBOUND_WEBHOOK_URL?: string;
  /** Incoming email from Resend. The route is disabled (404) until both are set. */
  RESEND_WEBHOOK_SECRET?: string;
  INBOUND_EMAIL_DOMAIN?: string;
  /** Email one-click unsubscribe (List-Unsubscribe). Non-secret config: the public
   *  https origin for the one-click URL and the mailto fallback address. The token
   *  is signed with CRM_TOKEN_SECRET. */
  CRM_PUBLIC_BASE_URL?: string;
  UNSUBSCRIBE_MAILTO?: string;
  CRM_ALLOW_LOCAL_TOKENS?: string;
  /** "1" limits this Worker to the allowlist. Any other value, including unset, is not parked. */
  CRM_PARKED?: string;
  /** Comma-separated emails (and phone numbers, for outbound SMS) allowed while parked. The opt-in token public-party opens only public party paths on a parked Worker. */
  CRM_PARKED_ALLOWLIST?: string;
  CRM_TOKEN_SECRET?: string;
  /**
   * TinyURL API v2 token for goninja.live party links. Not provisioned and not
   * listed in wrangler.jsonc. This is the only new secret the party flow needs.
   * Absent: short links fall back to the public party page and no API call is made.
   */
  TINYURL_API_TOKEN?: string;
  FIREBASE_PROJECT_ID?: string;
  /** Optional build marker surfaced on `/v1/health` (never a secret). */
  CRM_BUILD_VERSION?: string;
};

export type CrmLoaders = {
  loadFixtures: () => Promise<{ members: MemberRow[]; profiles: CimProfile[]; leads: LeadRow[] }>;
  loadPlatformFixtures: () => Promise<{
    membersCsv: string;
    paymentsCsv: string;
    profiles: CimProfile[];
    holds: StagingHold[];
    waivers: StagingWaiver[];
    paymentCrosswalkCsv?: string;
  }>;
  loadTasks: () => Promise<FirebaseTaskExport>;
  loadSchedule: () => Promise<ScheduleExport>;
};

const DATABASE_UNCONFIGURED = 'database_unconfigured';

function unavailable(name: string): never {
  throw new CrmError(503, 'fixtures_unavailable', name + ' is not available on this host.');
}

const unavailableLoaders: CrmLoaders = {
  loadFixtures: () => unavailable('Fixture import'),
  loadPlatformFixtures: () => unavailable('Staging import'),
  loadTasks: () => unavailable('Task import'),
  loadSchedule: () => unavailable('Schedule import'),
};

export function unconfiguredPool(): pg.Pool {
  const fail = () => {
    const err = new Error('Database is unavailable.') as Error & { code?: string };
    err.code = DATABASE_UNCONFIGURED;
    return Promise.reject(err);
  };
  return { query: fail, connect: fail } as unknown as pg.Pool;
}

function isCode(err: unknown, code: string) {
  return !!err && typeof err === 'object' && (err as { code?: string }).code === code;
}

/**
 * The families whose bill this family login may read. Null means no limit, as it was before anybody
 * could be given a sign-in. Where two parents each pay a part, neither may show the other's money to a
 * person who was added (guardianFamilies).
 */
async function billFamilies(pool: pg.Pool, actor: Actor): Promise<string[] | null> {
  if (actor.role !== 'guardian' || !await featureOn(pool as never, 'family_logins')) return null;
  return guardianFamilies(pool as never, actor).catch((err: unknown) => {
    if (err instanceof CrmError && err.code === 'guardian_only') return [];
    throw err;
  });
}

function memberView(row: Record<string, unknown>, actor: Actor, scope?: PayerScope, bills: string[] | null = null) {
  const base = {
    id: row.id,
    familyId: row.family_id,
    locationId: row.location_id,
    firstName: row.first_name,
    lastName: row.last_name,
    status: row.status,
    planName: row.plan_name || null,
    program: row.program || null,
    beltRank: row.beltRank ?? null,
    rankName: row.rankName ?? null,
    legacyLevel: row.legacyLevel ?? null,
    collarLevel: row.collarLevel ?? null,
  };
  if (actor.role === 'member') return base;
  const school = String(row.location_id || '');
  const money = actor.role === 'guardian' ? !actor.viewAs?.hideMoney && (!bills || bills.includes(String(row.family_id))) : moneyReaches(actor, school);
  const billing = {
    biller: row.biller || null,
    membershipStatus: row.membership_status ? statusShown(actor, school, String(row.membership_status)) : null,
    membershipId: row.membership_id || null,
    nextBillOn: money ? row.next_bill_on || null : null,
    paidThroughOn: money ? row.paid_through_on || null : null,
    // An instructor login sees no amounts, like the profile and the statements.
    amountCents: money && (actor.role === 'guardian' || canSeeStatements(actor)) ? row.amount_cents || null : null,
    cardExpired: money && row.card_expired === true,
    interval: row.interval || null,
  };
  if (actor.role === 'guardian' && scope?.separate) {
    const on = asDay(row.next_bill_on) || chicagoToday();
    return { ...base, ...billing, amountCents: ownCents(scope, [String(row.id)], row.amount_cents == null ? null : Number(row.amount_cents), on), cardExpired: ownCardExpired(scope), yourShare: true };
  }
  if (actor.role === 'guardian') return { ...base, ...billing };
  return {
    ...base,
    ...billing,
    ataMembershipNumber: row.ata_membership_number || null,
    gymdeskMemberId: row.gymdesk_member_id || null,
  };
}

/** Verifies a Firebase ID token against Google's current signing certs. Supplied by
 *  the Worker (`app.ts`); tests inject a network-free stub. */
export type FirebaseVerifier = (token: string) => Promise<Actor>;

/**
 * Turn the `Authorization: Bearer …` header into a verified {@link Actor}.
 *
 * - `allowLocalTokens` (dev/sandbox only, `CRM_ALLOW_LOCAL_TOKENS=1`): accept a
 *   locally-minted HMAC session token (`verifyToken`).
 * - otherwise (prod default `=0`): local/sandbox tokens are rejected; ONLY a real
 *   Firebase ID token is accepted, verified end-to-end by `verifyFirebase`. With no
 *   verifier wired (e.g. `FIREBASE_PROJECT_ID` unset) every request is denied.
 *
 * The two modes never overlap: a local HMAC token is not a valid Firebase JWT and a
 * Firebase token is not a valid HMAC token, so a forged local token can never be
 * accepted while the flag is off.
 */
async function actorFrom(
  authorization: string,
  tokenSecret: string,
  allowLocalTokens: boolean,
  verifyFirebase?: FirebaseVerifier,
): Promise<Actor> {
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  if (allowLocalTokens) return verifyToken(token, tokenSecret);
  if (!verifyFirebase) throw new CrmError(401, 'unauthorized', 'Sign in required.');
  return verifyFirebase(token);
}

/**
 * Refusals of the staff split payment routes that say what to do next: whom to pick, or the first day that works.
 * `quiet_hours` carries only `sendAnyway`, for the one reply an owner may send after hours (conversations.ts).
 */
const SHOWN_DETAILS = new Set(['choose_payer', 'too_early', 'whose_card', 'already_here', 'same_address', 'choose_address', 'payment_waiting', 'whole_or_share', 'quiet_hours']);

export async function dispatchCrm(input: {
  method: string;
  url: URL;
  authorization: string;
  readBody: () => Promise<string>;
  readRawBody?: () => Promise<Uint8Array>;
  contentType?: string;
  /** Raw `X-ANET-Signature` header for the inbound Authorize.net webhook. */
  anetSignature?: string;
  /** Raw `X-Twilio-Signature` header for the inbound Twilio SMS webhook. */
  twilioSignature?: string;
  /** Signature headers for incoming email from Resend. */
  svix?: SvixHeaders;
  /** Raw `X-Grok-Signature` header for the inbound Grok social-edit and Grok/ATA status callbacks. */
  grokSignature?: string;
  /** Raw `X-Hub-Signature-256` header for the inbound Facebook Lead Ads webhook. */
  fbSignature?: string;
  /** Client IP (cf-connecting-ip) for rate-limiting the public endpoints. */
  clientIp?: string;
  /** The visitor's address as lvlupma.com passes it on. Anyone can write this header, so it only ever adds a limit. */
  visitor?: string;
  userAgent?: string;
  /** Shared secret header for POST /v1/integrations/roster-feed. */
  rosterFeedToken?: string;
  /** Shared secret header for POST /v1/integrations/ads/intake. */
  adsIntakeToken?: string;
  /** Parked only. An allowlisted admin may load member routes as this family. */
  viewAsFamily?: string;
  /** Browser Origin. Staff CRM sends staff.lvlupma.com. The members proxy does not. */
  origin?: string;
  /** Browser Referer, used with Origin to tell Staff CRM from the Members Portal. */
  referer?: string;
  /** Optional `X-CRM-Portal: members` from a members proxy. */
  portalHeader?: string;
  pool: pg.Pool;
  env: CrmRuntimeEnv;
  tokenSecret: string;
  allowLocalTokens: boolean;
  /** Live Firebase ID-token verifier. Used only when local tokens are off (prod). */
  verifyFirebase?: FirebaseVerifier;
  loaders?: CrmLoaders;
  redact?: boolean;
  secrets?: string[];
  /** Set only by the view-as branch below, never from a request. */
  viewAsActor?: Actor;
}): Promise<DispatchResult> {
  const { method, url, pool, env } = input;
  const loaders = input.loaders || unavailableLoaders;
  const secrets = input.secrets || [];
  const redact = input.redact === true;
  let bodyCache: Promise<string> | null = null;
  const readBody = () => {
    if (!bodyCache) bodyCache = input.readBody();
    return bodyCache;
  };
  const fail = (err: unknown) => {
    if (err instanceof CrmError) {
      // Details can hold what the card network said, so only these are sent.
      const details = err.details && SHOWN_DETAILS.has(err.code) ? { details: err.details } : {};
      return { status: err.status, body: { error: { code: err.code, message: clientMessage(err.message, secrets, redact), ...details } } };
    }
    if (isCode(err, 'body_too_large')) {
      return { status: 413, body: { error: { code: 'body_too_large', message: 'Request body is too large.' } } };
    }
    if (isCode(err, DATABASE_UNCONFIGURED)) {
      return { status: 503, body: { error: { code: 'database_unavailable', message: 'Database is unavailable.' } } };
    }
    const raw = err instanceof Error ? err.message : 'error';
    const message = clientMessage(raw, secrets, redact);
    // Database errors carry a five-character code. Their text names tables and columns, so
    // it goes to the log and never to the screen.
    const pg = String((err as { code?: unknown } | null)?.code || '');
    const fromDatabase = /^[0-9A-Z]{5}$/.test(pg);
    if (!fromDatabase && /unknown code|does not apply|cannot be combined|used up|expired|not active|current members|new customers/i.test(message)) {
      return { status: 422, body: { error: { code: 'invalid_code', message } } };
    }
    if (redact) console.error(JSON.stringify({ code: 'error', message: redactText(raw, secrets) }));
    else console.error(err);
    if (['22P02', '22007', '22008'].includes(pg)) {
      return { status: 400, body: { error: { code: 'bad_request', message: 'Check the link and try again.' } } };
    }
    if (pg === '23503') {
      return { status: 409, body: { error: { code: 'conflict', message: 'Something this depends on is missing or still in use. Refresh and try again.' } } };
    }
    return { status: 500, body: { error: { code: 'error', message: 'Something went wrong. Try again.' } } };
  };

  const signIn = async () => input.viewAsActor
    || actorFrom(input.authorization, input.tokenSecret, input.allowLocalTokens, input.verifyFirebase);

  try {
    // A "View as family" link. First, so no route can run before its read-only rule.
    const viewToken = input.viewAsActor ? null : viewAsToken(input.authorization);
    if (viewToken) {
      return await dispatchViewAs({ token: viewToken, method, url, pool: pool as unknown as SqlPool }, viewAsActor =>
        dispatchCrm({ ...input, viewAsActor, viewAsFamily: '', portalHeader: 'members' }));
    }
    if (method === 'GET' && url.pathname === '/v1/health') {
      // Node (`src/server.ts`) serves this fallback. The Cloudflare Worker answers
      // `/v1/health` in `app.ts` before `dispatchCrm`, so production never hits this.
      const chargesOn = env.BILLING_CHARGES_ENABLED === '1';
      return {
        status: 200,
        body: {
          ok: true,
          charges: chargesOn,
          dryRun: !chargesOn,
          mode: env.AUTHORIZENET_MODE || 'sandbox',
          billingFlag: env.BILLING_CHARGES_ENABLED || '0',
          posChargesFlag: env.POS_CHARGES_ENABLED || '0',
          manualPaymentsFlag: env.MANUAL_PAYMENTS_ENABLED || '0',
          cardOnFileFlag: env.CARD_ON_FILE_ENABLED === '1' ? '1' : '0',
          cardUpdateLinksFlag: env.CARD_UPDATE_LINKS_ENABLED === '1' ? '1' : '0',
          automationDelivery: '0',
          pushDelivery: '0',
          webhookDelivery: '0',
          waiverEnforcement: '0',
          profileEdit: profileFlags().profileEdit,
          memberSelfEdit: profileFlags().memberSelfEdit,
        },
      };
    }
    const parts = url.pathname.split('/').filter(Boolean);
    const readJson = async () => {
      if (method === 'GET' || method === 'HEAD') return {} as Record<string, unknown>;
      const text = await readBody() || '';
      if (!text) return {} as Record<string, unknown>;
      try { return JSON.parse(text) as Record<string, unknown>; }
      catch { throw new CrmError(400, 'bad_json', 'Send JSON.'); }
    };
    // Inbound Authorize.net webhook: public to the user-auth layer but
    // signature-gated, and disabled entirely without a Signature Key. Verified
    // over the EXACT raw body, so it reads readBody() directly (never JSON.parse).
    if (isAuthnetWebhookPath(method, parts)) {
      const webhook = await handleAuthnetWebhook({
        method,
        parts,
        rawBody: await readBody(),
        signature: input.anetSignature,
        env,
        pool: pool as unknown as SqlPool,
      });
      if (webhook) return webhook;
    }
    // Inbound Facebook Lead Ads webhook: public to the user-auth layer but signature-gated
    // (X-Hub-Signature-256, HMAC-SHA256 over the raw body) and disabled (404) without
    // FB_APP_SECRET. GET is the subscription handshake. A verified notification is ACKed;
    // creating a lead from an inline field_data payload is gated by FB_LEADS_ENABLED. The
    // Graph API fetch + page→school mapping are a go-live step. Never charges.
    if (isFacebookWebhookPath(method, parts)) {
      const fb = await handleFacebookWebhook({
        method,
        parts,
        search: url.searchParams,
        rawBody: await readBody(),
        signature: input.fbSignature,
        pool: pool as unknown as SqlPool,
        env,
      });
      if (fb) return fb;
    }
    // Google Ads lead-form webhook. google_key is checked against GOOGLE_ADS_WEBHOOK_KEY.
    // Missing key → 404. Intake writes stay off until ADS_INTAKE_ENABLED=1. No Graph call.
    if (isGoogleAdsWebhookPath(method, parts)) {
      const google = await handleGoogleAdsWebhook({
        method,
        parts,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
      if (google) return google;
    }
    // Zapier / website JSON intake. The shared secret is enough; a staff session is
    // accepted later if the header is absent. Flag off validates and writes nothing.
    if (isAdsIntakePath(method, parts) && input.adsIntakeToken) {
      const intake = await handleAdsIntake({
        method,
        parts,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        actor: null,
        token: input.adsIntakeToken,
      });
      if (intake) return intake;
    }
    // Inbound Twilio SMS webhook (STOP/START/HELP): public to the user-auth layer
    // but X-Twilio-Signature-gated, disabled (404) without TWILIO_AUTH_TOKEN. The
    // signature is over the parsed form params + the configured URL, so it reads
    // the raw body directly.
    if (isTwilioInboundPath(method, parts)) {
      const inbound = await handleTwilioInbound({
        method,
        parts,
        rawBody: await readBody(),
        requestUrl: url.href,
        signature: input.twilioSignature,
        env,
        pool: pool as unknown as SqlPool,
      });
      if (inbound) return inbound;
    }
    // Incoming email from Resend: public to the user-auth layer but signature-gated,
    // disabled (404) until its settings exist. Verified over the exact raw body.
    if (isEmailInboundPath(method, parts)) {
      return await handleEmailInbound({
        rawBody: await readBody(),
        headers: input.svix || {},
        env,
        pool: pool as unknown as SqlPool,
      });
    }
    // Inbound Grok social-edit callback: public to the user-auth layer but
    // HMAC-gated, disabled (404) without SOCIAL_GROK_SIGNING_KEY. Verified over the
    // EXACT raw body before any state change — it is a webhook, not a session.
    if (isSocialCallbackPath(method, parts)) {
      const callback = await handleSocialCallback({
        method,
        parts,
        rawBody: await readBody(),
        signature: input.grokSignature,
        env,
        pool: pool as unknown as SqlPool,
      });
      if (callback) return callback;
    }
    // Inbound Grok/ATA status callback (grok-ata): the agent reports promotion
    // progress/result. Session-less — the agent authenticates by SIGNING the body
    // (X-Grok-Signature, HMAC over the raw body), verified before any parse/write.
    // Disabled (404) without GROK_ATA_SIGNING_SECRET; a bad signature is 401; a
    // redelivered callbackId is an idempotent no-op. It records status only — no
    // charge, no outbound.
    if (isGrokAtaCallbackPath(method, parts)) {
      const cb = await handleGrokAtaCallback({
        method,
        parts,
        rawBody: await readBody(),
        signature: input.grokSignature,
        env,
        pool: pool as unknown as SqlPool,
      });
      if (cb) return cb;
    }
    if (isMemberAnswerPath(method, parts)) {
      return await handleMemberAnswer({ method, search: url.searchParams, rawBody: async () => String(await readBody()), clientIp: String(input.clientIp || ''), pool, env });
    }
    // Email one-click unsubscribe: public, token-verified (no auth, no open action
    // on an unsigned request). The token rides in the `t` query param on the
    // page a person opens (GET, which changes nothing), its button, and the RFC-8058 one-click POST.
    if (isUnsubscribePath(method, parts)) {
      const unsub = await handleUnsubscribe({
        method,
        parts,
        token: url.searchParams.get('t'),
        page: url.searchParams.get('page') === '1',
        env,
        pool: pool as unknown as SqlPool,
      });
      if (unsub) return unsub;
    }
    // The newsletter question in an invite, and a family's private calendar link. No sign-in: both links
    // are secret. Off with their switches in crm_feature_flags.
    if (isFamilyEmailPath(method, parts)) {
      return await handleFamilyEmail({ method, token: url.searchParams.get('t'), choice: url.searchParams.get('choice'), pool: pool as unknown as SqlPool, env });
    }
    if (isFamilyCalendarPath(method, parts)) {
      return await handleFamilyCalendar({ parts, ip: input.clientIp, pool: pool as unknown as SqlPool });
    }
    if (isPublicProShopPath(method, parts)) {
      return await handleProShop({
        method,
        parts,
        search: url.searchParams,
        actor: null,
        body: {},
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Public member storefront catalog read (GET /v1/shop/catalog). No auth: it
    // lists active catalog items only, same open posture as the pro-shop items read.
    if (isPublicShopPath(method, parts)) {
      return await handleShop({
        method,
        parts,
        search: url.searchParams,
        actor: null,
        body: {},
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Member-facing self-service card-update link: public, token-verified (no auth, same
    // posture as unsubscribe). GET resolves the link to a minimal confirmation; the
    // COMPLETE write is gated by CARD_UPDATE_LINKS_ENABLED (default '0'). No card data ever
    // reaches this endpoint — the member enters their card at the processor's hosted form.
    if (isPublicCardUpdatePath(method, parts)) {
      return await handlePublicCardUpdate({
        method,
        parts,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Declined-card rescue: public HMAC link. GET shows school, amount, date,
    // and last4 only. COMPLETE takes an Accept.js token, never a card number.
    // Vaulting stays behind BILLING_CHARGES_ENABLED and AUTHORIZENET_MODE.
    if (isPublicCardRescuePath(method, parts)) {
      return await handlePublicCardRescue({
        method,
        parts,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isPublicWave1Path(method, parts)) {
      return await handleWave1({
        method,
        parts,
        search: url.searchParams,
        actor: null,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    const platformCtx = async (actor: Actor | null) => {
      const raw = method === 'GET' || method === 'HEAD' ? null : JSON.parse(await readBody() || '{}');
      return handlePlatform({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: raw,
        pool,
        env,
        clientIp: input.clientIp,
        loadStaging: () => loaders.loadPlatformFixtures(),
      });
    };
    if (isPublicWaiverPath(method, parts)) {
      // Nobody has to sign in, but a parent who has may sign for their own child.
      let signer: Actor | null = null;
      if (parts[3] === 'sign' && input.authorization.startsWith('Bearer ')) {
        try { signer = await signIn(); } catch { signer = null; }
      }
      return await handleWaivers({
        method,
        parts,
        search: url.searchParams,
        actor: signer,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
        public: true,
      });
    }
    // An instructor's picture for the families' app. Only one an instructor or a manager uploaded, and only while they are listed.
    if (isLessonPhotoPath(method, parts)) return await handleLessonPhoto(pool as unknown as SqlPool, parts[4]);
    if (parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'events') {
      if (method === 'GET' && parts.length === 3) {
        return await listMemberSiteEvents(pool as unknown as SqlPool, env);
      }
      const publicBody = await readJson();
      // Optional member actor: a signed-in member books with member pricing; an
      // anonymous visitor (no/invalid token) books as a guest. The public page
      // never REQUIRES a login.
      let viewer: Actor | null = null;
      if (input.authorization && input.authorization.startsWith('Bearer ')) {
        try { viewer = await signIn(); }
        catch { viewer = null; }
      }
      // Persisted CRM events (events-admin) resolve by slug here — the staff
      // "Copy link" URL. Member-or-guest, capacity, price tiers, and promo codes
      // (via the unified discount engine). Preview / no-charge. Only a host with no
      // database shows the made-up sample events. With one, a link that is not in it
      // is not an event. A real database error still fails the request.
      try {
        const persisted = await handleEventsPublic({
          method,
          parts,
          search: url.searchParams,
          body: publicBody,
          actor: viewer ? { role: viewer.role, memberId: viewer.memberId, email: viewer.email, familyIds: viewer.familyIds } : null,
          pool: pool as unknown as SqlPool,
          env,
          clientIp: input.clientIp,
          deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
        });
        if (!persisted) throw new CrmError(404, 'not_found', 'Event not found.');
        return persisted;
      } catch (err) {
        if (!isCode(err, DATABASE_UNCONFIGURED)) throw err;
      }
      return handlePublicEvents({
        method,
        parts,
        search: url.searchParams,
        body: publicBody,
        env,
        events: sampleStudioEvents(),
      });
    }
    // Public Go Ninja camp registration (camp-registration). No auth: a website
    // visitor picks several camp weeks, adds several children, and registers under an
    // opaque reg key — reading ONLY their own registration. Listing weeks / starting a
    // pending registration / the ICS / the receipt stay open; the COMPLETE step is
    // gated by CAMP_REGISTRATION_ENABLED and, even on, is a PREVIEW / no-charge intent.
    if (isCampRegistrationPath(parts)) {
      return await handleCampRegistration({
        method,
        parts,
        search: url.searchParams,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
      });
    }
    if (parts[0] === 'v1' && parts[1] === 'public' && (parts[2] === 'parties' || parts[2] === 'party-host')) {
      return handlePartyRsvp({
        method,
        parts,
        search: url.searchParams,
        body: await readJson(),
        env,
        actor: null,
      });
    }
    // Go Ninja After School: signing up, the waitlist, and a spot held for one family. No auth, and it
    // never charges. Off until an owner turns it on.
    if (parts[0] === 'v1' && parts[1] === 'public' && parts[2] === AFTER_SCHOOL_BASE) {
      return await handleAfterSchoolPublic({
        method,
        parts,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
        deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    // Booking Go Ninja camp weeks, no-school days, and nights: dates, paying, and a family's private
    // page. No auth. Off for each program and location until an owner turns it on.
    if (parts[0] === 'v1' && parts[1] === 'public' && parts[2] === CAMP_BASE) {
      return await handleCampBook({
        method,
        parts,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
        deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    // Booking a Go Ninja birthday party: open times, paying, and the guest and host pages. No
    // auth. Off for each location until an owner turns it on, and the older paths under this
    // base, which could book a party without payment, answer 410.
    if (isPartyBookingPath(parts)) {
      return await handlePartyBook({
        method,
        parts,
        search: url.searchParams,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
        deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    // Remaining GymDesk website links (schedule, shop, prepaid, party widgets,
    // s= sessions, contact, roster feed, Go Ninja login, print schedule, playbook).
    // Each flag defaults off. Shop checkout cannot leave the Authorize.net sandbox.
    if (isWebsiteHandoffPath(method, parts)) {
      return await handleWebsiteHandoff({
        method,
        parts,
        search: url.searchParams,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
        tokenSecret: input.tokenSecret,
        allowLocalTokens: input.allowLocalTokens,
        rosterToken: input.rosterFeedToken,
      });
    }
    // Are family referral links on? No auth, and it never takes a code. 404 while they are off.
    if (isPublicReferralLinkPath(parts)) return await publicReferralLink(pool as unknown as SqlPool, method);
    // Which upgrade words to show: three booleans, no sign-in, no input. All false on any error.
    if (isUpgradePublicPath(method, parts)) return await handleUpgradePublic(pool as unknown as Queryable);
    // Public per-school "join" landing pages: a cold website prospect submits interest and
    // it becomes a CRM lead (source 'join_page'). No auth. Gated OFF by JOIN_PAGES_ENABLED
    // (default '0') — while off it validates + echoes and writes no lead. Never charges.
    if (isPublicJoinPath(method, parts)) {
      return await handlePublicJoin({ body: await readJson(), pool: pool as unknown as SqlPool, env, clientIp: input.clientIp });
    }
    // Public enrollment plan catalog for the join pages: lists a school's active membership
    // options so a post-trial prospect can pick one. No auth, read-only — it reflects the
    // admin-managed catalog and never charges or writes.
    if (isPublicEnrollPlansPath(method, parts)) {
      return await handlePublicEnrollPlans({ search: url.searchParams, pool: pool as unknown as SqlPool });
    }
    // Public enroll WRITE for the join pages (POST /v1/public/enroll/member — namespaced so it
    // does not shadow the existing /v1/public/enroll lead endpoint). A post-trial prospect
    // picks a plan and enrolls. No auth. Gated OFF by PUBLIC_ENROLL_ENABLED (default '0') —
    // while off it returns the price and writes nothing; when on it saves a request that
    // staff finish at the desk. It never creates a member, takes a card, or charges.
    if (isPublicEnrollPath(method, parts)) {
      return await handlePublicEnroll({ body: await readJson(), pool: pool as unknown as SqlPool, env, clientIp: input.clientIp });
    }
    if (isPublicEnrollAcceptPath(method, parts)) {
      return await handlePublicEnrollAccept({ search: url.searchParams, pool: pool as unknown as SqlPool, env, clientIp: input.clientIp, visitor: input.visitor });
    }
    if (isPublicEnrollQuotePath(method, parts)) {
      return await handlePublicEnrollQuote({ body: await readJson(), pool: pool as unknown as SqlPool, env, clientIp: input.clientIp, visitor: input.visitor, authorization: input.authorization, verifySession: input.authorization ? signIn : undefined });
    }
    if (isPublicEnrollCheckoutPath(method, parts)) {
      return await handlePublicEnrollCheckout({
        body: await readJson(), pool: pool as unknown as SqlPool, env, clientIp: input.clientIp, visitor: input.visitor, userAgent: input.userAgent,
        authorization: input.authorization, verifySession: input.authorization ? signIn : undefined,
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    if (isPublicEnrollWaiverPath(method, parts)) {
      return await handlePublicEnrollWaiver({ search: url.searchParams, pool: pool as unknown as SqlPool, env, clientIp: input.clientIp, visitor: input.visitor });
    }
    // Family handoff page. The token is signed at the desk and carries no phone
    // or email. The page asks for those fields here, then complete reuses the
    // pipeline convert (still gated by MEMBERS_PIPELINE_WRITE_ENABLED).
    // The private link a payer of a split gets. It shows their own share and nothing about the other payer.
    if (isPublicSplitSetupPath(method, parts)) {
      return await handlePublicSplitSetup({ parts, body: await readJson(), pool: pool as unknown as SqlPool, env, clientIp: input.clientIp });
    }
    if (method === 'GET' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'prefill' && parts.length === 4) {
      return await publicEnrollPrefill(pool, url.searchParams.get('t'), input.tokenSecret);
    }
    if (method === 'POST' && parts[0] === 'v1' && parts[1] === 'public' && parts[2] === 'enroll' && parts[3] === 'complete' && parts.length === 4) {
      return await publicEnrollComplete(pool as unknown as SqlPool, await readJson(), env, input.tokenSecret);
    }
    // Public hold/cancel intake. No auth. Off (HOLD_CANCEL_CRM_ENABLED '0') returns
    // disabled and writes nothing, so lvlupma.com/hold-cancel keeps writing Firebase.
    // On, the request lands in the staff queue. It does not approve, pause billing,
    // or charge. Checked before the session so the form does not need a staff token.
    if (isPublicHoldCancelPath(method, parts)) {
      return await handlePublicHoldCancel({
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        clientIp: input.clientIp,
        today: chicagoToday(),
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    // Free first classes, called by lvlupma.com. The school's own switch decides, and no answer
    // names a family or a child.
    if (isGnAskPath(parts)) return await handleGnAsk({ method, parts, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env, origin: input.origin, clientIp: input.clientIp });
    if (isAdpPublicPath(method, parts)) return await handleAdpPublic({ method, parts, body: readJson, pool: pool as unknown as SqlPool, env, authorization: input.authorization, clientIp: input.clientIp });
    if (isWebNamePath(parts)) return await handleWebName({ method, parts, body: readJson, pool: pool as unknown as SqlPool, env, authorization: input.authorization });
    if (isPublicFirstClassPath(parts)) {
      return await handleFirstClassPublic({
        method, parts, search: url.searchParams, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env,
        clientIp: input.clientIp, visitor: input.visitor, userAgent: input.userAgent,
      });
    }
    if (isPublicPlatformPath(parts)) {
      const result = await platformCtx(null);
      if (result) return result;
    }
    if (method === 'POST' && url.pathname === '/v1/auth/otp') {
      return handleSandboxOtp(await readJson(), env, input.tokenSecret);
    }
    if (method === 'POST' && url.pathname === '/v1/auth/session') {
      return handleSandboxSession(await readJson(), env, input.tokenSecret, input.allowLocalTokens);
    }
    // Bot credentials are not staff logins. They are handled before Firebase sign-in
    // and cannot open any staff route.
    if (looksLikeBotToken(input.authorization)) {
      // The one path outside /v1/bot a bot may use: the newsletter studio, to prepare a draft.
      // The studio checks the bot switch, the credential and its scope itself, and refuses every send.
      if (isNewsletterStudioPath(method, parts)) {
        const raw = isNewsletterImageUpload(method, parts);
        return await handleNewsletters({
          method,
          parts,
          actor: null,
          authorization: input.authorization,
          search: url.searchParams,
          body: raw || method === 'GET' || method === 'HEAD' ? {} : await readJson(),
          rawBody: raw ? await input.readRawBody?.() : undefined,
          contentType: input.contentType,
          env,
          pool: pool as unknown as SqlPool,
        });
      }
      if (!isBotPath(parts)) refuseBotOnStaffRoute();
      const bot = await authenticateBot(pool as unknown as SqlPool, input.authorization);
      if (isPartyConciergePath(parts)) {
        return await handlePartyConcierge({
          method, parts, bot, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, search: url.searchParams,
        });
      }
      // Newsletters as blocks. Off until newsletter_bot is on. The picture upload is bytes, not JSON.
      if (isBotNewsletterPath(parts)) {
        const raw = isBotNewsletterImageUpload(method, parts);
        return await handleBotNewsletters({
          method, parts, search: url.searchParams, bot,
          body: raw || method === 'GET' ? {} : await readJson(),
          rawBody: raw ? await input.readRawBody?.() : undefined,
          contentType: input.contentType,
          pool: pool as unknown as SqlPool, env,
        });
      }
      return await handleBotRoutes({
        method, parts, search: url.searchParams, bot,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool, env,
      });
    }
    if (isBotPath(parts)) throw new CrmError(401, 'unauthorized', 'Sign in required.');
    let actor = await signIn();
    assertRouteAccess(method, parts, actor);
    if (isCrmFlagsPath(method, parts)) return await handleCrmFlags(pool as unknown as SqlPool, actor);
    if (isOwnerBotPath(method, parts)) {
      return await handleOwnerBots({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    if (isOwnerPartyReviewPath(method, parts)) {
      return await handleOwnerPartyReview({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    if (isHtmlNewsletterPath(method, parts)) {
      return await handleNewsletter({ actor, body: await readJson(), env, pool: pool as unknown as SqlPool });
    }
    if (isParticipantPath(method, parts)) {
      return await handleParticipants({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), env, pool: pool as unknown as SqlPool,
      });
    }
    if (isSessionCopyPath(method, parts)) {
      return await handleSessionCopy({ parts, actor, body: await readJson(), pool: pool as unknown as SqlPool });
    }
    // From here a money route sees only the schools where this login has the money side.
    actor = actorForRoute(method, parts, actor, url.searchParams);
    const viewAs = viewAsFamilyDecision(env, actor, input.viewAsFamily || url.searchParams.get('viewAsFamily'));
    if ('error' in viewAs) {
      return { status: 400, body: { error: { code: 'bad_family', message: 'Family id must be a uuid.' } } };
    }
    if (viewAs.apply) {
      try {
        await pool.query(
          `insert into audit_log (actor_email, action, entity_type, entity_id)
           values ($1, 'view_as_family', 'family', $2)`,
          [actor.email, viewAs.familyId],
        );
      } catch {
        return { status: 503, body: { error: { code: 'view_as_audit_failed', message: 'View-as could not be recorded.' } } };
      }
      actor = actorViewingAsFamily(actor, viewAs.familyId);
    }
    actor = actorForFamilySelfService(actor, method, parts);
    if (isFinanceSnapshotPath(method, parts)) {
      return await handleFinanceSnapshot({
        method,
        parts,
        search: url.searchParams,
        actor,
        env,
        pool: pool as unknown as SqlPool,
      });
    }
    if (isOutboundPath(method, parts)) {
      return await handleOutbound({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        env,
        pool: pool as unknown as Queryable,
      });
    }
    if (isNewsletterStudioPath(method, parts)) {
      const raw = isNewsletterImageUpload(method, parts);
      return await handleNewsletters({
        method,
        parts,
        actor,
        authorization: input.authorization,
        search: url.searchParams,
        body: raw || method === 'GET' || method === 'HEAD' ? {} : await readJson(),
        rawBody: raw ? await input.readRawBody?.() : undefined,
        contentType: input.contentType,
        env,
        pool: pool as unknown as SqlPool,
      });
    }
    // Pictures inside the emails staff write.
    if (isEmailPicturePath(method, parts)) {
      return await handleEmailPictures({
        method,
        parts,
        search: url.searchParams,
        actor,
        rawBody: isPictureUpload(method, parts) ? await input.readRawBody?.() : undefined,
        contentType: input.contentType,
        pool: pool as unknown as SqlPool,
      });
    }
    // One lead's texts and emails, both ways. Empty while message_leads is off.
    if (isLeadMessagesPath(method, parts)) {
      return await handleLeadMessages({ parts, actor, pool: pool as unknown as SqlPool });
    }
    // Staff-written email and SMS. Checked before the platform messages routes.
    if (isStaffMessagePath(method, parts)) {
      return await handleStaffMessages({
        method,
        parts,
        actor,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
      });
    }
    // Email or text the people on an event's roster. Off until event_roster_messages is on.
    if (isEventMessagesPath(method, parts)) {
      return await handleEventMessages({
        method, parts, actor, body: method === 'GET' ? {} : await readJson(), env, pool: pool as unknown as SqlPool,
      });
    }
    // Messages as threads: one row per person or family, both directions. Reads, and marking read. It sends nothing.
    if (isMessagePeoplePath(method, parts)) {
      return await handleMessagePeople({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), env, pool: pool as unknown as SqlPool,
      });
    }
    // Two-way texts and emails, one conversation per phone or email.
    if (isConversationPath(method, parts)) {
      return await handleConversations({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        env,
        pool: pool as unknown as SqlPool,
      });
    }
    if (isGuardianEditPath(method, parts)) {
      return await handleGuardianEdit({ parts, actor, body: await readJson(), pool: pool as unknown as SqlPool });
    }
    // Whether a parent gets an email each time tuition is paid. Off until a parent asks. Sends nothing.
    if (isStaffReceiptsPath(method, parts)) {
      return await handleStaffReceipts({ parts, actor, body: await readJson(), pool: pool as unknown as SqlPool });
    }
    // People who look like one family on separate accounts. Staff look and decide. Off with family_groups.
    if (isFamilyGroupsPath(method, parts)) {
      return await handleFamilyGroups({ method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env: env as never });
    }
    // Extra phones and emails for a family, such as a parent in another home. Saves
    // contact details only, and grants no sign-in by itself. With family_logins on, `access` does.
    if (isStaffContactPath(method, parts) || isFamilyContactPath(method, parts)) {
      const handle = parts[1] === 'desk' ? handleStaffContacts : handleFamilyContacts;
      return await handle({
        method,
        parts,
        actor,
        body: method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readJson() : {},
        pool: pool as unknown as SqlPool,
      });
    }
    // A family changes its own details. Behind the database switch member_self_edit, which this
    // route reads itself; off answers 404. It turns on nothing else.
    if (isFamilyProfilePath(method, parts)) {
      return await handleFamilyProfile({ method, parts, actor, body: method === 'POST' || method === 'PATCH' ? await readJson() : {}, pool: pool as unknown as SqlPool });
    }
    // A family asks for a relative who already trains here, and staff finish what touches money.
    if (isFamilyLinksPath(method, parts)) {
      return await handleFamilyLinks({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    if (isStaffFamilyRequestsPath(method, parts)) {
      return await handleStaffFamilyRequests({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    // Waiver coverage / compliance report (leg-waiver). The go-live proof layer over
    // the existing waiver library: a finance-scoped staff route that classifies every
    // ACTIVE member against the membership waiver template(s) that apply to them
    // (covered / missing / needs_resign) and, optionally, RECORDS a point-in-time
    // attestation for the owner's par-signoff. It reads the waiver tables and writes
    // ONLY its own snapshot table (waiver_coverage_snapshots) — it signs NO waiver,
    // charges NO card, and flips NO gate. Checked before the general waiver routes so
    // /v1/waivers/coverage is not swallowed by them.
    if (isWaiverCoveragePath(method, parts)) {
      return await handleWaiverCoverage({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Data-retention candidate report (leg-retention). The go-live proof of a retention
    // posture: a finance-scoped staff route that, per data class, COUNTS records past
    // their retention window (candidates) and, optionally, RECORDS a counts-only
    // point-in-time attestation for the owner's sign-off. It issues only select/count
    // queries over the data-class tables and writes ONLY its own attestation table
    // (retention_review_snapshots) — it deletes NOTHING, signs NO waiver, charges NO
    // card, and flips NO gate. Disposition of past-window records is out of scope and
    // left to a future, owner-gated step.
    if (isRetentionPath(method, parts)) {
      return await handleRetention({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Segmented bulk-email backend (segmented bulk email). The API the recipient
    // picker calls: a per-location segment query (rank / age / program / location),
    // consent-honoring recipient resolution (primary + household secondary email,
    // hard-suppressed addresses withheld), per-location sender identity, and a GATED
    // (dry-run-only) broadcast record. It records who WOULD receive a send and sends
    // NOTHING — the send path refuses while AUTOMATION_DELIVERY_ENABLED is off and no
    // code puts email on the wire. Finance + location scoped. Checked before the
    // general platform routes so /v1/locations/:id/email-sender is not swallowed.
    if (isAudiencePath(method, parts)) {
      return await handleAudience({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isMemberWaiverPath(method, parts)) {
      return await handleMemberWaivers({
        method, parts, search: url.searchParams, actor, body: await readJson(), env,
        pool: pool as unknown as SqlPool, clientIp: input.clientIp,
      });
    }
    if (isWaiverPath(method, parts)) {
      return await handleWaivers({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        clientIp: input.clientIp,
      });
    }
    if (isProfilePath(method, parts)) {
      return await handleProfileEdit({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        env,
        pool: pool as unknown as SqlPool,
      });
    }
    if (isClassSchedulerPath(method, parts)) {
      return handleClassScheduler({
        method,
        parts,
        actor,
        body: await readJson(),
        search: url.searchParams,
      });
    }
    // Class schedule BUILDER (schedule-builder). Persists recurring class_templates
    // and materializes dated class_sessions — the same sessions the live booking and
    // check-in paths read. Staff/admin, school-scoped, gated by SCHEDULE_BUILDER_ENABLED:
    // while off, create/update/publish are PREVIEW (validate + report what WOULD be
    // written, persist nothing). Reads (list) are always live. Never charges or sends.
    if (isCamePath(method, parts)) {
      return await markCame(pool as unknown as SqlPool, actor, parts[3], await readJson(), env);
    }
    if (isWillNotCheckInPath(method, parts)) {
      return await willNotCheckIn(pool as unknown as SqlPool, actor, url.searchParams, env);
    }
    if (isClassSessionPath(method, parts)) {
      return await handleClassSession({
        method, parts, actor, env, search: url.searchParams,
        pool: pool as unknown as SqlPool,
        body: method === 'GET' ? {} : await readJson(),
      });
    }
    if (isExtendClassesPath(method, parts)) return await handleExtendClasses({ method, actor, env, pool: pool as unknown as SqlPool, body: method === 'GET' ? {} : await readJson() });
    if (isClassSchedulePath(method, parts)) {
      return await handleClassSchedule({
        method,
        parts,
        actor,
        pool: pool as unknown as SqlPool,
        env,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
      });
    }
    if (isMemberMediaPath(method, parts)) {
      const raw = isRawPhotoUpload(method, parts);
      return await handleMemberMedia({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: raw || method === 'GET' || method === 'HEAD' ? {} : await readJson(),
        rawBody: raw ? await input.readRawBody?.() : undefined,
        contentType: input.contentType,
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Rank-advancement and tournament preview. Staff only. RANK_EVENT_APPLY_ENABLED
    // defaults off, so this validates and returns the plan without inserting.
    // Sample member ids are never written. Nothing here charges a card.
    if (isRankEventPath(method, parts)) {
      return await handleRankEvents({
        method,
        parts,
        actor,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Staff Add/Edit/Delete Event (events-admin). A persisting create/edit/delete,
    // staff/admin-scoped and gated by EVENTS_WRITE_ENABLED. While off it keeps the
    // PREVIEW behavior (validate + map the dashboard form, persist nothing). Wired
    // BEFORE the general /v1/events handler so /v1/events/admin is not swallowed.
    // Nothing here registers a member or charges a card.
    if (isEventsAdminPath(parts)) {
      return await handleEventsAdmin({
        method,
        parts,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // An instructor's own bio, picture, rate and lesson times. Off until private_lessons_online is on.
    if (isLessonDeskPath(parts)) {
      const raw = isLessonPhotoUpload(method, parts);
      return await handleLessonDesk({
        method, parts, search: url.searchParams, actor,
        body: raw || method === 'GET' ? {} : await readJson(),
        rawBody: raw ? await input.readRawBody?.() : undefined,
        contentType: input.contentType,
        // The Worker's own address, for the picture's link.
        origin: url.origin,
        pool: pool as unknown as SqlPool,
      });
    }
    // Who is told about a private lesson, and how. Owners and managers only: it has mobile numbers.
    if (isLessonAlertPath(parts)) {
      return await handleLessonAlerts({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isPrivateLessonsAdminPath(parts)) {
      return await handlePrivateLessonsAdmin({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Tournaments: the rules of one event, signing people up for its events, changes, and the roster.
    // Before the event roster, which shares the /v1/events/:id paths. Charges nothing.
    if (isTournamentPath(parts)) {
      return await handleTournament({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // Staff event roster: add members / quick-add walk-in guests, cancel a spot,
    // move a registration to another event, and read the roster. Wired BEFORE the
    // general /v1/events handler so these paths are not swallowed. Writes are gated
    // by EVENT_REGISTRATION_ENABLED; the roster read and the transfer-target list
    // stay available either way. A move keeps the same registration and payment.
    // Never charges.
    if (isEventRegistrationPath(parts)) {
      return await handleEventRegistration({
        method,
        parts,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    if (parts[0] === 'v1' && parts[1] === 'events') {
      return handleCrossBrandEvents({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
      });
    }
    // The register asks what a student already paid for in the members app. Staff only, and it only reads.
    if (isStaffAppOrdersPath(method, parts)) {
      return await handleStaffAppOrders({ actor, search: url.searchParams, pool: pool as unknown as SqlPool });
    }
    if (isProShopPath(method, parts)) {
      return await handleProShop({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    // Staff storefront: inventory add/edit, per-school stock moves, and the GymDesk
    // catalog importer. Catalog writes only — orders stay preview-only and nothing
    // here charges. POST /v1/shop/inventory/adjust never calls Authorize.net.
    if (isShopPath(method, parts)) {
      return await handleShop({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isStaffWave2Path(method, parts, url.searchParams)) {
      return await handleWave2({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Live door check-in (ops-checkin). Student arrival punch, gated off by
    // CHECKIN_ENABLED. Records attendance only — never charges. The member is
    // resolved server-side from the identifier.
    if (isCheckinPath(method, parts)) {
      const sqlPool = pool as unknown as SqlPool;
      const res = await recordCheckin(sqlPool, actor, await readJson(), env);
      // ops-firstcheckin: after a NEW live punch is recorded, source the
      // billing anchor from real attendance — fill a blank first_checkin_at
      // with the member's real earliest check-in (MIN across live + migrated).
      // Idempotent and gated by the same CHECKIN_ENABLED; it only fills a
      // blank, so it never moves an existing anchor and never changes who or
      // when anyone is charged. Best-effort: the attendance row is already
      // written, so an anchor hiccup must not fail the check-in.
      if (res.status === 201 && res.body && (res.body as { memberId?: string }).memberId) {
        try {
          await promoteFirstCheckinAnchor(sqlPool, String((res.body as { memberId: string }).memberId), env);
        } catch { /* attendance is recorded; anchor promotion is best-effort */ }
      }
      return res;
    }
    if (isUndoCheckinPath(method, parts)) {
      return await undoCheckin(pool as unknown as SqlPool, actor, parts[2], env);
    }
    // Live booking & capacity enforcement (ops-booking). Self-service family
    // booking of a class seat, gated off by BOOKING_ENABLED. Enforces capacity
    // atomically (a per-session row lock), rolls a full class to the waitlist,
    // refuses a double-book, and scopes the member to the signed-in family —
    // scheduling only, never a charge. The preview platform-api booking routes
    // are untouched; this is the hardened path that is safe to enable live.
    if (isBookingPath(method, parts)) {
      const sqlPool = pool as unknown as SqlPool;
      const payload = await readJson();
      if (parts.length === 4 && parts[3] === 'cancel') {
        return await cancelClassSeat(sqlPool, actor, { ...payload, bookingId: parts[2] }, env);
      }
      return await bookClassSeat(sqlPool, actor, payload, env);
    }
    // Family multi-member booking (family-booking). A signed-in parent books a class
    // or registers for an event for SEVERAL of their OWN family members at once,
    // reusing the per-member booking/event backends — household-scoped, member
    // pricing per child, capacity → waitlist per member. The class path honors the
    // same BOOKING_ENABLED gate (off ⇒ preview); the event path is preview only, as
    // events-public persists nothing. Neither ever charges.
    if (isFamilyWaiverPath(method, parts)) {
      if (!actor) throw new CrmError(401, 'unauthorized', 'Sign in required.');
      return await handleFamilyWaivers({
        method, parts, actor, body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool, clientIp: input.clientIp, userAgent: input.userAgent,
      });
    }
    if (isFamilyPicksPath(method, parts)) return await handleFamilyPicks(pool as unknown as SqlPool, actor);
    if (isFamilyCustomPath(method, parts)) {
      return await handleFamilyCustom({
        method, parts, search: url.searchParams, body: method === 'GET' ? {} : await readJson(), actor,
        pool: pool as unknown as SqlPool, env, deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    // Pro Shop gear ordered in the members app. Off at every school until an owner turns it on. The saved
    // default method only: a card number or a card token in the body is refused before anything else.
    if (isFamilyShopOrdersPath(method, parts)) {
      return await handleFamilyShopOrders({
        method, parts, body: method === 'GET' ? {} : await readJson(), actor,
        pool: pool as unknown as SqlPool, env, deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    if (isFamilyBookingPath(method, parts)) {
      return await handleFamilyBooking({
        method,
        parts,
        search: url.searchParams,
        body: await readJson(),
        actor,
        pool: pool as unknown as SqlPool,
        env,
        deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    // Two payers on one student's tuition. Only a share's own "charge" can take money.
    if (isSplitPath(method, parts)) {
      return await handleSplits({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env,
      });
    }
    // Refunds, credits, and account adjustments. The ledger write always works.
    // The gateway refund runs only when BILLING_CHARGES_ENABLED is on. The host is
    // sandbox unless AUTHORIZENET_MODE=live and AUTHORIZENET_LIVE=1. With the flag
    // off the ledger is recorded and the gateway is not called.
    if (isFailedPaymentsPath(method, parts)) {
      return await handleFailedPayments({
        method,
        parts,
        actor,
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Declined Card Rescue staff queue. Reads the rescue cases (and open
    // billing_dunning rows). Send stays behind the existing delivery flags.
    // Retry never charges from this screen.
    if (isCardRescuePath(method, parts)) {
      return await handleCardRescue({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    if (isPaymentRefundPath(method, parts)) {
      return await handlePaymentRefund({
        paymentRef: parts[3],
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    // What the payment is booked for, so the refund window can ask what happens to it. Only reads.
    if (isRefundBookingsPath(method, parts)) {
      return await handleRefundBookings({ paymentRef: parts[3], actor, db: pool as unknown as Queryable, env });
    }
    if (isTransactionsPath(method, parts)) {
      return await handleTransactions({ actor, search: url.searchParams, db: pool as unknown as Queryable, env });
    }
    if (isGymdeskHistoryPath(method, parts)) {
      return await handleGymdeskHistory({ actor, search: url.searchParams, db: pool as unknown as Queryable });
    }
    if (isPaymentTasksPath(method, parts)) {
      return await handlePaymentTasks({ method, parts, actor, db: pool as unknown as Queryable });
    }
    // A note on that list about an online enrollment payment: finish it with the payment already taken, or clear it. Never charges.
    if (isOnlineEnrollFinishPath(method, parts)) {
      return await handleOnlineEnrollFinish({ parts, actor, body: await readJson(), pool: pool as unknown as SqlPool, followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) });
    }
    if (isPaymentControlsPath(method, parts)) {
      return await handlePaymentControls({ method, actor, body: method === 'GET' ? {} : await readJson(), db: pool as unknown as Queryable, env });
    }
    if (isOldRefundPath(method, parts)) refuseOldRefund(actor);
    if (isAccountAdjustmentPath(method, parts)) {
      return await postAccountAdjustment(pool as unknown as SqlPool, actor, await readJson());
    }
    if (isOneOffChargePath(method, parts)) {
      return await handleOneOffCharge({
        actor,
        body: await readJson(),
        env,
        db: pool as unknown as Queryable,
        store: sqlClaimStore(pool as unknown as Queryable),
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    // Card charges and refunds with no clear answer, for staff to look up. Nothing here charges a card.
    if (isChargesToCheckPath(method, parts)) {
      return await handleChargesToCheck({
        method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env,
      });
    }
    // Staff email the receipt of a payment the CRM took, however old.
    if (isPaymentReceiptPath(method, parts)) {
      return await handlePaymentReceipt({ paymentRef: parts[3], actor, body: await readJson(), db: pool as unknown as Queryable, followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) });
    }
    // Per-school billing pause. Finance-only. Sets billing_paused and nothing
    // else: it cannot turn on live Authorize.net or the global charge flag.
    if (isSchoolGatePath(method, parts)) {
      return await handleSchoolGates({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Explicit Jan 1 2027 amount. Finance-only. Stores an approved amount beside
    // the plan and GymDesk's draft, and returns a before/after preview. It does
    // not change a price and does not charge.
    if (isJan1AmountPath(method, parts)) {
      return await handleJan1Amounts({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Sales tax & compliant receipts (ops-tax). A finance-scoped staff route reads
    // or sets a location's tax rate and issues an itemized receipt (tax separately
    // stated, totals reconcile). It writes ONLY its own tables (tax_rates, receipts,
    // receipt_line_items) and NEVER charges a card or calls the gateway. Inert by
    // data: with no tax_rates row for a location its effective rate is 0, so a
    // receipt issues with no tax until finance staff seed a rate — no new flag.
    if (isTaxReceiptPath(method, parts)) {
      return await handleTaxReceipts({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Staff Members pipeline (members-pipeline). The real backend for the Members
    // view: one board running Leads -> Trials -> Active / On Hold / Canceled.
    // GET /v1/members/pipeline lists one bucket with per-bucket counts (staff +
    // location scoped, always available). The POST transitions (book-trial,
    // convert, hold, resume, cancel, reactivate) are gated OFF by
    // MEMBERS_PIPELINE_WRITE_ENABLED (default '0') and return disabled while off.
    // It reuses leads.pipeline_status + members.status and the 059 annotation
    // columns; it NEVER charges a card, calls the gateway, or touches billing.
    // Checked before the generic /v1/members routes so /pipeline is not read as a
    // member id.
    if (isMembersPipelinePath(method, parts)) {
      return await handleMembersPipeline({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Bulk member actions (bulk-member-actions). The owner's GymDesk-style "check off
    // students → bulk action" dispatcher. POST /v1/members/bulk-action resolves a
    // selection ({ memberIds | basketId | groupId | audienceQuery }) to a SCOPED member
    // set — reusing the bulk-email picker's own resolution — then fans out into the
    // EXISTING per-member operation: email/sms (reuse recipient resolution; delivery stays
    // gated), hold/cancel (reuse the members-pipeline transition), or add_to_group. Gated
    // OFF by BULK_ACTIONS_ENABLED (default '0'): while off it resolves + previews the
    // affected set and performs NO send, hold, cancel, or mutation; nothing charges.
    // Checked before the generic /v1/members routes so /bulk-action is not read as an id.
    if (isBulkActionPath(method, parts)) {
      return await handleBulkAction({
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Member groups (bulk-member-actions). The durable, named GROUPINGS the "save these
    // students as a group" flow writes and the dispatcher targets. GET lists / reads a
    // group (static members or a live rule filter). Writes (create / rename / add / remove
    // / delete) are gated OFF by BULK_ACTIONS_ENABLED (default '0') and return disabled
    // while off. Staff-scoped (created-by + location); a group stores member ids or a
    // filter — no address, no send, no charge.
    if (isMemberGroupsPath(method, parts)) {
      return await handleMemberGroups({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Google-review request campaigns (review-requests). A STAFF-side way to push a prompt
    // to SPECIFIC members, a saved GROUP, or ALL members asking for a Google review. The
    // recipient set reuses the SAME scoped resolver as the bulk-email picker / bulk-action
    // dispatcher; delivery reuses the SAME gated email/SMS paths; consent is the SAME
    // hard-suppression store. GET/PUT /v1/reviews/links is the per-location Google review
    // URL (admin; the PUT is held behind REVIEW_REQUESTS_ENABLED). POST /v1/reviews/campaigns
    // RESOLVES the audience, builds each member's ask with THEIR location's link, and RECORDS
    // the campaign + per-recipient rows as a PREVIEW — it SENDS/QUEUES NOTHING (no live send
    // path ships here). GET /v1/reviews/campaigns/:id reads a campaign's per-recipient
    // statuses. Staff/admin scoped; nothing on this path charges a card.
    if (isReviewRequestsPath(method, parts)) {
      return await handleReviewRequests({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Automated milestone review asks + reputation (review-automation). Siblings of the
    // review-request routes: GET/PUT /v1/reviews/milestones is the per-(school, milestone)
    // auto-ask config — which milestones (first check-in, belt test / promotion) fire an
    // ask, after how long, on which channel (admin; the PUT is held behind
    // REVIEW_REQUESTS_ENABLED, so a milestone ships dark). GET /v1/reviews/reputation is a
    // read-only roll-up over the review-ask recipient rows (asked / sent / clicked /
    // reviewed), scoped to the actor's locations. The automated ask itself reuses the
    // review-request campaign path (createReviewCampaign) — it RECORDS a preview and
    // SENDS/QUEUES NOTHING; nothing here charges a card.
    if (isReviewAutomationPath(method, parts)) {
      return await handleReviewAutomation({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        query: url.searchParams,
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Incident reports (incidents). The old dashboard lets a staffer LOG an injury /
    // behavior incident against a student and track its follow-up; the CRM had no
    // equivalent. POST /v1/incidents logs one against a member (the member is loaded with
    // the shared scoped loader, so a member outside the actor's locations is refused). GET
    // /v1/incidents?member=&location= lists incidents scoped to the actor's locations; GET
    // /v1/incidents/:id reads one with its follow-up notes; PATCH /v1/incidents/:id sets the
    // follow-up status, flips the guardian-notified RECORD flag, and/or adds a follow-up
    // note. Staff/admin only. WRITES are gated OFF by INCIDENTS_ENABLED (default '0') and
    // return { disabled: true } while off; reads stay available. An incident is a record —
    // nothing here charges a card, calls a gateway, or sends a message. (The staff UI to
    // log / view incidents is a follow-up; this ships the backend only.)
    if (isIncidentsPath(method, parts)) {
      return await handleIncidents({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        db: pool as unknown as SqlPool,
        env,
      });
    }
    // Go Ninja household sibling-discount RULES config (staff Household discounts
    // control). GET reads the published rules; PUT upserts them, gated OFF by
    // HOUSEHOLD_DISCOUNTS_ENABLED (default '0') — while off it validates and echoes
    // but persists nothing. Config only; nothing here charges, credits, or sends.
    if (isHouseholdDiscountsPath(method, parts)) {
      return await handleHouseholdDiscounts({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Gift cards (stored-value). Issue / look up / list / redeem. WRITES gated OFF by
    // GIFT_CARDS_ENABLED (default '0') — while off they return { disabled: true } and
    // persist nothing. A gift card is an internal balance ledger: nothing here charges,
    // authorizes, or touches a card/gateway.
    if (isGiftcardsPath(method, parts)) {
      return await handleGiftcards({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Calendar automation scan: a READ-ONLY preview of which calendar automations
    // (birthday, anniversary, membership_ending) would fire on a date, for members in
    // scope. Enrolls nothing and delivers nothing — delivery stays gated on the engine's
    // own run path (AUTOMATION_DELIVERY_ENABLED). Staff/admin, school-scoped.
    if (isCalendarScanPath(method, parts)) {
      return await handleCalendarScan({ actor, search: url.searchParams, pool: pool as unknown as SqlPool });
    }
    // AI booking concierge ("Sensei"): config + an inbound-message handler that drafts a
    // reply and auto-pauses when a human replies. Staff-authed. The handler is a PREVIEW
    // (persists/sends nothing) while CONCIERGE_ENABLED is off (default '0'); config PUT is
    // gated too. It never sends over a carrier here and never charges.
    if (isConciergeConfigPath(method, parts)) {
      return await handleConciergeConfig({
        method,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isConciergeHandlePath(method, parts)) {
      return await handleConciergeHandle({ actor, body: await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // Belt-testing events: roster + scoring + belt-order report + promote tracking. Staff/
    // admin, school-scoped. Writes gated OFF by BELT_TESTING_ENABLED (default '0'). Nothing
    // charges — price_cents is a planning figure; promotion is recorded, not applied here.
    if (isTestingPromotionsPath(method, parts)) {
      return await handleTestingPromotions({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isTestingEventsPath(method, parts)) {
      return await handleTestingEvents({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Rank-gated content library: members read only what their rank unlocks; staff see all
    // and manage items (create/update/delete) gated OFF by CONTENT_LIBRARY_ENABLED (default
    // '0'). Reading is open to signed-in members. Nothing here charges.
    if (isContentPath(method, parts)) {
      return await handleContent({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' || method === 'DELETE' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Attendance-roster alerts: a READ-ONLY per-member flag set (past-due, expired,
    // birthday, pinned note) for the floor-desk roster + kiosk. Staff/admin, school-scoped.
    // Nothing to gate — it writes nothing and reads only data staff already see.
    if (isRosterAlertsPath(method, parts)) {
      return await handleRosterAlerts({ actor, search: url.searchParams, pool: pool as unknown as SqlPool });
    }
    // Retention Radar: quiet students, new-member drop-off, hold returns.
    // Reads existing check-ins, holds, and notes. Message sends reuse the
    // outbound flags and stay off unless those flags are on. No new Worker var.
    if (isRetentionRadarPath(method, parts)) {
      return await handleRetentionRadar({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // GymDesk roster migration importer: bring a GymDesk export (families + members) into
    // the CRM, idempotently via external_ids. Admin only. dryRun previews (ungated, writes
    // nothing); a real import is gated OFF by GYMDESK_IMPORT_ENABLED (default '0'). Nothing
    // here charges, sends, or touches billing — it migrates roster records only.
    if (isGymdeskImportPath(method, parts)) {
      return await handleGymdeskImport({ actor, body: await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // Rank refresh and midterm snapshot. Off unless RANK_REFRESH_ENABLED is "1".
    // wrangler ships that flag as "0". Dry-run writes nothing.
    // Apply inserts rank events and updates rank labels only. Staff only.
    if (isRankRefreshPath(method, parts)) {
      return await handleRankRefresh({
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isMidtermRefreshPath(method, parts)) {
      return await handleMidtermRefresh({
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isBlackBeltListPath(method, parts)) {
      return await handleBlackBeltList({
        actor,
        pool: pool as unknown as SqlPool,
      });
    }
    if (isBlackBeltPath(method, parts)) {
      return await handleBlackBeltCard({
        actor,
        memberId: parts[2],
        pool: pool as unknown as SqlPool,
      });
    }
    if (isBlackBeltWritePath(method, parts)) {
      return await handleBlackBeltWrite({
        method,
        parts,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    if (isLegacyRefreshPath(method, parts)) {
      return await handleLegacyRefresh({
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isLegacyRosterPath(method, parts)) {
      return await handleLegacyRoster({
        actor,
        school: url.searchParams.get('school') || 'all',
        pool: pool as unknown as SqlPool,
      });
    }
    // GymDesk class-schedule importer: bring the weekly schedule over as class_templates so
    // members can book. Admin only, idempotent via external_ids. dryRun previews; a real
    // import is gated OFF by GYMDESK_IMPORT_ENABLED. Books no one and charges nothing.
    if (isGymdeskClassImportPath(method, parts)) {
      return await handleGymdeskClassImport({ actor, body: await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // GymDesk history importer (v2): the rest of a member's record — belt/rank history,
    // attendance, notes, and the pro-shop catalogue. Admin only, idempotent via external_ids
    // (products key on sku). dryRun previews; a real import is gated OFF by
    // GYMDESK_IMPORT_ENABLED. Promotes/books/charges no one; migrates records only.
    if (isGymdeskHistoryImportPath(method, parts)) {
      return await handleGymdeskHistoryImport({ actor, body: await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // Facebook lead-ads ingestion: map a Facebook lead to a CRM lead (source 'facebook')
    // so it enters the pipeline + fires new_lead automations. Staff-authed. Writing the
    // lead is gated OFF by FB_LEADS_ENABLED (default '0') — while off it maps + validates
    // and returns { disabled: true }, persisting nothing. Nothing here charges or calls FB.
    if (isFacebookLeadsPath(method, parts)) {
      return await handleFacebookLead({ actor, body: await readJson(), pool: pool as unknown as SqlPool, env });
    }
    if (isAdsIntakePath(method, parts)) {
      const intake = await handleAdsIntake({
        method,
        parts,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        actor,
        token: input.adsIntakeToken,
      });
      if (intake) return intake;
    }
    if (isAdsStaffPath(method, parts)) {
      const ads = await handleAdsStaff({
        method,
        parts,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        actor,
      });
      if (ads) return ads;
    }
    // Class reminders. GET lists who would be reminded and sends nothing. POST sends,
    // and only when the scheduled-sending switch in the database is on (off by default).
    if (isClassReminderScanPath(method, parts) || isClassReminderRunPath(method, parts)) {
      return await handleClassReminderScan({ method, actor, search: url.searchParams, pool: pool as unknown as SqlPool, env });
    }
    // Conversion funnel: a READ-ONLY lead → trial → member report. Staff/admin, school-
    // scoped. Nothing to gate — it writes nothing and reads only data staff already see.
    if (isFunnelPath(method, parts)) {
      return await handleFunnel({ actor, search: url.searchParams, pool: pool as unknown as SqlPool });
    }
    // Student map: a READ-ONLY aggregation of where members live, by postal code. Staff/
    // admin, school-scoped. Nothing to gate — it writes nothing, charges nothing, and
    // calls no external geocoder; it returns counts per postal, never a home address.
    if (isGeoStudentsPath(method, parts)) {
      return await handleGeoStudents({ actor, search: url.searchParams, pool: pool as unknown as SqlPool });
    }
    // Pro-shop promo codes (staff management). List is a read; create / deactivate are
    // gated OFF by PROMO_CODES_ENABLED (default '0'). A code carries no money and charges
    // nothing — applying one at checkout only reduces a charge-free preview order total.
    if (isShopPromosPath(method, parts)) {
      return await handleShopPromos({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Card-on-file: an OPAQUE processor token per member (never a card number). List is a
    // read; add / set-default / remove are gated OFF by CARD_ON_FILE_ENABLED (default '0').
    // Storing a method charges nothing.
    if (isPaymentMethodsPath(method, parts)) {
      return await handlePaymentMethods({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' || (method === 'DELETE') ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Point-of-sale "Create a charge" (staff, on a member profile): assemble a cart of
    // misc / event / item lines, each tagged with a revenue category, and get the priced
    // draft back. GET /v1/pos/categories is an ungated read. POST /v1/pos/charge charges a
    // saved method only when POS_CHARGES_ENABLED and BILLING_CHARGES_ENABLED are both on.
    if (isPosChargePath(method, parts)) {
      return await handlePosCharge({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        env,
        db: pool as unknown as Queryable,
        store: saleClaimStore(pool as unknown as SqlPool),
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    // Record a CASH or CHECK payment — money received in person. Record-only: no
    // processor, no card, never a charge, so it does not need BILLING_CHARGES_ENABLED.
    // POST /v1/pos/manual-payment is gated OFF by MANUAL_PAYMENTS_ENABLED (default
    // '0') → it returns a priced draft and writes nothing. GET lists recorded ones.
    if (isManualPaymentPath(method, parts)) {
      return await handleManualPayment({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    // Installment plans: split a total into scheduled future payments. Preview + list are
    // reads; creating a plan is gated OFF by INSTALLMENTS_ENABLED (default '0'). charged is
    // always false — this schedules, it never charges.
    // Upgrade payments: the fee, a year in full, the rest of a prepaid year. 404 while upgrade_flow is off.
    // A charge happens only when a school lead or an owner presses, through the one-off charge path and its guards.
    // Dated promotions on the upgrade fee, for an owner or a person who sets up discounts. { on: false } while upgrade_promos is off.
    if (isUpgradePromosPath(method, parts)) {
      return await handleUpgradePromos({ method, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    if (isUpgradeDuesPath(method, parts)) {
      return await handleUpgradeDues({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), env, pool: pool as unknown as SqlPool,
        store: sqlClaimStore(pool as unknown as Queryable), followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    if (isPlanPaymentPath(method, parts)) {
      return await handlePlanPayments({
        method, parts, actor, body: method === 'GET' ? {} : await readJson(), env, db: pool as unknown as Queryable,
        store: sqlClaimStore(pool as unknown as Queryable), followUp: followUpDepsFromEnv(env, pool as unknown as Queryable),
      });
    }
    if (isInstallmentPlansPath(method, parts)) {
      return await handleInstallmentPlans({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Self-service card-update links (staff side): issue a per-member tokenized link and
    // list a member's links. Issuing is gated OFF by CARD_UPDATE_LINKS_ENABLED (default
    // '0') — while off it returns { disabled: true } and persists nothing. The member
    // uses the link through the public card-update route above. Nothing here charges.
    if (isCardUpdateLinksPath(method, parts)) {
      return await handleCardUpdateLinks({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Settings, Memberships: what each plan gives, what kind each class is, and the switch
    // for each LVLUP school. Before the Settings area, which owns the rest of this path.
    if (isClassAccessSettingsPath(method, parts)) {
      return await handleClassAccessSettings(pool as unknown as SqlPool, actor, method, parts, method === 'GET' ? {} : await readJson());
    }
    // The Settings area: one read per school, one partial save per section, and its
    // history. Gated by role and school inside, not by an env flag. Never charges or sends.
    if (isSchoolSettingsPath(method, parts)) {
      return await handleSchoolSettings({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // CRM time clock (timeclock). The CRM's OWN staff clock behind the staff-desk
    // clock UI and the Home quick-punch — SEPARATE from the dashboard's Firebase
    // ceo/timeclock. POST /v1/timeclock/clock-in and /clock-out open and close the
    // actor's own punch; POST /v1/timeclock/punches/:id/correct is an admin/ops
    // payroll correction. All three are gated OFF by TIMECLOCK_ENABLED (default
    // '0') and return disabled while off. GET /v1/timeclock/status (the actor's
    // own clock state + today's / this-week's worked totals) and GET
    // /v1/timeclock/timesheet (hours by day for a staff member or a location,
    // scoped so a plain staff member reads only their own) stay available. A punch
    // is a worked-time record; nothing here charges a card or touches billing.
    if (isTimeclockPath(method, parts)) {
      return await handleTimeclock({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // CRM payroll (payroll). Turns the time clock's punch rows into what to PAY:
    // GET /v1/payroll/rates lists per-staff effective-dated hourly rates; GET
    // /v1/payroll/run computes, for each staff member in scope, worked hours ×
    // the rate effective on each day = gross; GET /v1/payroll/run.csv is that run
    // as a CSV download. The WRITES — PUT /v1/payroll/rates (edit a rate) and POST
    // /v1/payroll/run (persist a run snapshot) — are gated OFF by PAYROLL_ENABLED
    // (default '0') and return disabled while off, with the computed preview still
    // included. Admin/finance only (assertFinance), school-scoped. Payroll is a
    // RECORD + CALCULATION + EXPORT only: there is no payout rail and nothing here
    // charges a card or pays anyone — every response carries paid:false.
    if (isPayrollPath(method, parts)) {
      return await handlePayroll({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Trial conversion -> plan selection + billing setup (conversion-enroll).
    // Makes a trial able to ENROLL without a front-desk person. GET /v1/enroll/plans
    // lists the program+tier tuition plans (one rate each) + one-time team add-ons.
    // POST /v1/enroll/convert is the SELF-SERVE path (a guardian/member completing
    // their OWN enrollment — email-scoped to their own lead). POST
    // /v1/members/pipeline/convert-with-plan is the STAFF-ASSISTED fallback (staff +
    // location scoped). Both convert the trial, attach the chosen plan, and record a
    // billing INTENT, gated by CONVERSION_BILLING_ENABLED (default '0'): off ⇒ the
    // plan + intent are recorded and the member is created, but the membership
    // carries NO scheduled draft and the intent stays 'recorded'. It NEVER charges a
    // card, NEVER calls the gateway, and refuses to run against a live gateway — the
    // shared charge gate stays the only money path and is closed by default. Checked
    // before the generic /v1/members routes and alongside the pipeline routes
    // (convert-with-plan is not a pipeline action, so the two never collide).
    // Family referral links: the family's own card, and the staff page. Off until an owner turns them on.
    if (isFamilyReferralPath(parts)) {
      return await handleFamilyReferrals({ method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    // LVLUP badges: the family's own students, and the staff Badges page. Off until the switch achievements is on.
    if (isAchievementPath(parts)) {
      return await handleAchievements({ method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    // LVLUP LifeLinks: a family nominates its own student, and staff approve and hand out the clip. Off until the switch lifelinks is on.
    if (isLifeLinkPath(parts)) {
      return await handleLifeLinks({ method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }
    // The desk's enrollment form, and website signups waiting for staff.
    if (isWebRequestPath(parts)) return await handleWebRequests({ method, parts, search: url.searchParams, actor, pool: pool as unknown as SqlPool });
    if (isFirstClassStaffPath(parts)) {
      return await handleFirstClassStaff({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env,
      });
    }
    if (isMemberAutomationPath(parts)) {
      return await handleMemberAutomations({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env,
      });
    }
    if (isEnrollHouseholdPath(method, parts)) {
      return await handleEnrollHousehold({
        parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env,
      });
    }
    if (isConversionEnrollPath(method, parts)) {
      return await handleConversionEnroll({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Family multi-member enrollment + link-to-existing-household (family-enroll).
    // The owner's GymDesk pain point: linked family members have to SWITCH PROFILES
    // to enroll each kid. POST /v1/enroll/family enrolls SEVERAL children in one
    // pass (each with their own plan), applies the sibling rate across the set, and
    // sets up ONE payer for the family; POST /v1/families/:id/members adds a NEW kid
    // to an EXISTING household at the sibling rate. It builds on the family/member
    // model (household/forms) and the conversion-enroll plan + billing-intent path —
    // it does NOT fork them. Scope: a guardian/member may only enroll into THEIR OWN
    // family; staff/admin may enroll for any (location scoped per plan). Gated by the
    // REUSED CONVERSION_BILLING_ENABLED (default '0', NO new charge flag): off ⇒ the
    // family + members + plans + a billing INTENT are recorded and the members are
    // created, but each membership carries NO scheduled draft and the intent stays
    // 'recorded'. It NEVER charges a card, NEVER calls the gateway, refuses a live
    // gateway, and takes only an existing vaulted CIM profile REFERENCE (no card
    // number). Checked alongside the enroll routes, before the generic /v1/members
    // and the GET /v1/families/:id read, which it never collides with (distinct
    // method + path shape).
    if (isFamilyEnrollPath(method, parts)) {
      return await handleFamilyEnroll({
        method,
        parts,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Membership lifecycle (membership-lifecycle). The owner-readiness MUST-HAVE on
    // top of the coarse "On Hold" pipeline status: a true DATE-RANGED FREEZE with
    // AUTO-RESUME and a program/location/plan TRANSFER. POST /v1/memberships/:id/freeze
    // suspends recurring billing for [startOn, endOn] by writing an 'active' holds row
    // (the billing engine's existing draft selection already skips a membership with an
    // active hold covering the day, and resumes after end_on — no engine change).
    // POST /v1/memberships/:id/resume ends a freeze early; POST /v1/memberships/:id/transfer
    // repoints the membership's plan_id (+ location) so the next draft bills the new rate,
    // validating the target (canonical school, active plan, legal program/tier combo).
    // GET /v1/memberships/:id/lifecycle lists the freezes + transfers. Writes are
    // staff/admin-scoped and gated OFF by MEMBERSHIP_LIFECYCLE_ENABLED (default '0'):
    // while off every write returns disabled and persists nothing; reads stay available.
    // NOTHING here charges a card, calls the gateway, writes an invoice, or moves money
    // — a freeze SUSPENDS billing, it does not move it. Checked before the generic
    // /v1/members routes under the distinct /v1/memberships prefix.
    if (isMembershipLifecyclePath(method, parts)) {
      return await handleMembershipLifecycle({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Future-dated cancellations and the hold/cancel approval queue. Writes are
    // staff-scoped and gated OFF by HOLD_CANCEL_CRM_ENABLED (default '0'): while
    // off they return disabled and persist nothing, and the public form stays on
    // Firebase. Reads (upcoming cancels, the member profile, the queue) stay
    // available. Approving a cancel schedules it; approving a hold writes an
    // approved hold for those dates. Nothing here charges or writes an invoice.
    if (isHoldCancelStaffPath(method, parts)) {
      return await handleHoldCancelStaff({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
        today: chicagoToday(),
      });
    }
    // Plan-catalog admin (plan-catalog). The WRITE side of the plan model the
    // conversion picker READS: GET /v1/plan-catalog/plans and /addons list the
    // membership plans (program + frequency + tier -> one monthly rate, + offered
    // term) and the team / membership add-ons, staff-scoped (admins see every
    // school). POST / PATCH / DELETE create / edit / activate / delete a plan or
    // add-on — ADMIN-ONLY and gated behind PLAN_CATALOG_WRITE_ENABLED (default
    // '0'): while off every write returns disabled and persists nothing. Editing
    // the catalog NEVER charges a card, calls the gateway, or schedules a draft —
    // conversion-enroll stays the only (gated, non-charging) place a plan becomes a
    // billing intent. Checked alongside the enroll routes under the distinct
    // /plan-catalog prefix, so it never collides with /v1/members or /v1/enroll.
    if (isPlanCatalogPath(method, parts)) {
      return await handlePlanCatalog({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Daily recurring billing runner. Finance-scoped. GET lists runs and items.
    // POST defaults to a dry-run preview. A live manual run needs dryRun: false,
    // confirm: true, and recurring_billing_config.enabled. The runner itself
    // still refuses to charge unless dry_run is false and the existing charge
    // flags and merchant gates are open. Checked before /v1/admin/billing/:id
    // so "runs" is not treated as a school id.
    if (isBillingActionPath(method, parts)) {
      return await handleBillingActions({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Credits on tuition, from a student's profile. Never charges a card.
    if (isTuitionCreditPath(method, parts)) {
      return await handleTuitionCredits({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    if (isDailyRecurringBillingPath(method, parts)) {
      return await handleDailyRecurringBilling({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Admin / Settings console (admin-settings). The CRM equivalent of the old
    // dashboard's "Team Access": GET /v1/admin/staff lists staff logins + their
    // dash tier, home school and school scope; /admin/locations lists the canonical
    // six (display name, brand, active); /admin/programs surfaces the program /
    // tier / team taxonomy and links to the plan catalog for pricing (no second
    // pricing model). GET /v1/admin/bookings/:id and /admin/membership/:id return
    // the sample GymDesk policy for that school. GET /v1/admin/tax-rates lists each
    // school's sales-tax rate (reusing migration 044's tax_rates columns, no new
    // table) with the read-only taxable-category reference. Every endpoint needs the
    // Settings right (reads included); the writes (add / edit / deactivate staff, edit a
    // location's name / active, and the booking / membership patches) are gated
    // behind ADMIN_SETTINGS_WRITE_ENABLED (default '0') — while off they return
    // disabled and persist nothing. Booking and membership patches are not stored
    // even when the flag is on. Nothing here charges a card or calls a gateway.
    // Checked under the distinct /v1/admin prefix, so it never collides with
    // /v1/members or /v1/plan-catalog.
    if (isAdminSettingsPath(method, parts)) {
      return await handleAdminSettings({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Unified discount engine (discounts). GET/POST /v1/discounts manage the one
    // discount primitive (staff/admin; config only). POST /v1/discounts/apply-preview
    // resolves a cart through the single applyDiscounts layer every checkout calls —
    // best-wins non-stacking plus stackable opt-in, with deferred (installment-
    // targeted) discounts surfaced separately. It is pure preview math: nothing is
    // charged, and tax applies AFTER on the discounted line subtotals. Gated by
    // DISCOUNTS_ENABLED (default '0'), surfaced on every response.
    if (isDiscountPath(method, parts)) {
      return await handleDiscounts({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Referral feature (referrals). A member invites friends by phone/email
    // (member-scoped; delivery stays a gated dry run). The internal hooks are
    // staff/admin: enrolled schedules the friend's FREE 2ND INSTALLMENT as a
    // deferred discount at cycle 2 (the friend pays the full first installment —
    // no free first month), and payment-success releases the referrer's bonus,
    // which enrollment never does. Gated by REFERRAL_ENABLED (default '0'):
    // everything records/previews, nothing credits or sends live.
    if (isReferralPath(method, parts)) {
      return await handleReferrals({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Grok social-posting pipeline (social-posts). Staff upload → (gated) Grok edit
    // dispatch → MM/admin approval → (gated) scheduled/posted. GET lists the queue and
    // POST creates an upload (staff). The dispatch step only QUEUES a signed job while
    // SOCIAL_POSTING_ENABLED is off and the approve step stops at `approved`; NOTHING
    // is dispatched to Grok and nothing is posted. The signed inbound Grok callback is
    // handled above (HMAC-gated, no session). Nothing here charges a card.
    if (isSocialPath(method, parts)) {
      return await handleSocial({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // HQ Home owner KPI summary (hq-kpis). GET /v1/hq/summary is the real,
    // actor-scoped, per-brand aggregation behind the owner's HQ Home mock: revenue
    // by category for the current month (LVLUP tuition/events/merchandise/
    // private_lessons, Go Ninja afterschool/summer_camp/misc_events/mvmt_academy/
    // merch/birthday_parties — buckets with no derivable source come back null, not
    // fabricated), today's class slate / who's-teaching-where, and the next ~30
    // days of events with fill % = registered ÷ capacity. Staff + location scoped;
    // admins see every school. READ-ONLY: it only SELECTs, needs NO feature flag,
    // and never charges a card, calls a gateway, writes a table, or enables anything.
    if (isDeskVitalsPath(method, parts)) {
      assertStaff(actor);
      return await deskVitals(pool as unknown as SqlPool, actor, env, url.searchParams.get('asOf') || undefined);
    }
    // The staff price sheet. Reads only, and off until the switch price_sheet is on.
    if (isPriceSheetPath(method, parts)) return await priceSheet(pool as unknown as SqlPool, actor, url.searchParams);
    if (isClassListPath(method, parts)) return await classList(pool as unknown as SqlPool, actor, parts[3], url.searchParams, env);
    if (isMembersListPath(method, parts)) return await membersList(pool as unknown as SqlPool, actor, url.searchParams, env);
    if (isDeskLivePath(method, parts)) {
      return await handleDeskLive({
        method,
        parts,
        search: url.searchParams,
        actor,
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isStaffMePath(method, parts)) {
      return await staffMe(pool as unknown as SqlPool, actor);
    }
    if (isHqSummaryPath(method, parts)) {
      assertStaff(actor);
      return await handleHqSummary({
        search: url.searchParams,
        actor,
        pool: pool as unknown as SqlPool,
      });
    }
    // Member rank & belt system (member-portal belt progression + self-service
    // rank correction). GET /v1/members/:id/rank reads a member's verified rank,
    // any pending self-report, the next belt, and the projected test date. POST
    // .../rank/correct lets a MEMBER self-correct within ±2 ranks (recorded pending
    // an instructor's confirmation; the verified rank does NOT move). POST
    // /v1/rank-requests/:id/confirm is the instructor's confirm/deny (confirm sets
    // the verified rank). The writes are gated behind RANK_SELF_SERVICE_ENABLED
    // (default off ⇒ 503); reads stay available. It writes ONLY its own tables
    // (member_belt_status, rank_change_requests) and NEVER charges a card.
    if (isRankPath(method, parts)) {
      return await handleRank({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Grokbot -> ATA belt-testing promotion hook (grok-ata), staff/admin side.
    // POST /v1/grok-ata/promote builds a SIGNED promotion job (each student's
    // from->to rank, test date, location, ATA number) and emits it; GET
    // /v1/grok-ata/jobs/:id reads the job status. Emit is gated by GROK_ATA_ENABLED
    // (off ⇒ records `queued`, NO outbound). The signed callback the agent calls
    // back on is handled above (session-less, HMAC-verified). The agent + ATA
    // automation are out of scope. It writes ONLY its own tables and never charges.
    if (isGrokAtaStaffPath(method, parts)) {
      return await handleGrokAtaStaff({
        method,
        parts,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Persisted shadow-billing runs (par-shadow). A finance-scoped staff route
    // computes what the NEW (gated-off) billing engine WOULD charge on a day and
    // compares it to what GymDesk actually charged, then PERSISTS the counts +
    // dollar drift (and the member-level discrepancies) for review across the
    // parallel-run window. It writes ONLY its own tables (shadow_billing_runs,
    // shadow_billing_discrepancies) and NEVER charges a card or calls the gateway —
    // the shadow module has no charge code path. No new flag: record-only + finance.
    if (isShadowBillingPath(method, parts)) {
      return await handleShadowRuns({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Parallel-run reconciliation (par-reconcile). The review layer over the
    // persisted shadow runs: a finance-scoped staff route drives each shadow
    // discrepancy to a RESOLUTION and rolls the window up into a PREPARED go/no-go
    // recommendation for the owner's separate sign-off. It writes ONLY its own
    // tables (shadow_discrepancy_resolutions, parallel_reconciliation_signoffs) and
    // reads the par-shadow tables — it NEVER charges a card, calls the gateway, or
    // reconciles real money. No new flag: record-only + finance.
    if (isParallelReconcilePath(method, parts)) {
      return await handleParallelReconcile({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    // Parallel-run QuickBooks reconciliation (par-qbo). The QBO tie-out layer: a
    // finance-scoped staff route derives the would-be QuickBooks journal/revenue the
    // NEW (gated-off) engine produces for a window and reconciles it, per
    // category/account/school, against the GymDesk-booked figures the reviewer
    // supplies — recording a prepared "books match / off by $X" check for the owner's
    // sign-off. It writes ONLY its own tables (qbo_parallel_reconciliations,
    // qbo_parallel_line_variances), runs under assertQboOffline, and NEVER charges a
    // card, calls a gateway, or SYNCS to QuickBooks. No new flag: it reuses the
    // existing QBO_ENABLED / QBO_SYNC_ENABLED gates (both "0") and works read-only.
    if (isQboParallelPath(method, parts)) {
      return await handleQboParallel({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // One lead, opened: the profile, a change to it, and a note. Each checks the school and the side itself.
    // Before the older lead routes below, which take no phone number.
    if (isLeadPagePath(method, parts)) {
      return await handleLeadPage({ method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool });
    }

    if (isStaffWave1Path(method, parts, url.searchParams)) {
      return await handleWave1({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // The party board. It answers null for the two lists that pages from before it still read.
    if (parts[0] === 'v1' && parts[1] === 'parties') {
      const party = await handlePartyStaff({
        method,
        parts,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        actor,
        deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
      if (party) return party;
    }
    // The Go Ninja side: After School, camps, and Parent Night Out. Off until crm_sides says so.
    if (parts[0] === 'v1' && parts[1] === 'goninja') {
      return await handleGoNinja({
        method,
        parts,
        search: url.searchParams,
        body: method === 'GET' ? {} : await readJson(),
        env,
        pool: pool as unknown as SqlPool,
        actor,
        deps: { followUp: followUpDepsFromEnv(env, pool as unknown as Queryable) },
      });
    }
    if (isStaffPartyListPath(method, parts)) {
      return await listStaffPartyBookings(pool as unknown as SqlPool, actor, url.searchParams.get('locationId') || '');
    }
    // Events importer (events-import). A staff/admin-scoped preview route that copies
    // FUTURE events from the current dashboard's Firebase `ceo/events` export into the
    // CRM `events` table, idempotently keyed on the Firebase event key via an
    // `external_ids` crosswalk (system `firebase_events`). It writes event RECORDS only
    // — no registration, no charge — and imported rows land published=false. Checked
    // before the general platform routes so /v1/platform/events/import is not swallowed.
    if (isEventsImportPath(method, parts)) {
      return await handleEventsImport({
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        asOf: url.searchParams.get('asOf') || undefined,
      });
    }
    if (isAuthedPlatformPath(parts)) {
      const result = await platformCtx(actor);
      if (result) return result;
    }

    if (method === 'GET' && url.pathname === '/v1/me') {
      // The answer of before, key for key. `emailVerified` is only for the Worker's own checks.
      const { emailVerified: _own, ...me } = actor;
      // The first page a new sign-in opens. Nothing to write while family_logins is off.
      await noteFirstSignIn(pool as unknown as SqlPool, actor);
      return { status: 200, body: me };
    }
    // Member-facing billing self-service (member-billing). Member/guardian scoped:
    // a signed-in member or guardian sees ONLY their own family's billing, and a
    // staff/admin/anonymous actor with no member identity is rejected inside
    // memberFamilyScope. GET returns history + balance + masked cards. Pay is
    // PREVIEW-ONLY: it goes through the gated charge builder and never submits.
    // Saved cards are changed on /v1/me/payment-methods.
    if (isMemberPaymentMethodsPath(method, parts)) {
      return await handleMemberPaymentMethods({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    if (isMyMessagesPath(method, parts)) {
      return await handleMyMessages({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env });
    }
    if (isMyReceiptsPath(method, parts)) {
      return await handleMyReceipts({ method, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // A family places its own hold (family-holds). Off at each school until staff turn it on in
    // Settings. Moves the next payment; never charges. No family route cancels a membership.
    if (isMemberSplitPath(method, parts)) {
      return await handleMemberSplit({ method, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env });
    }
    // The members app's Membership upgrade page. Read only: a family cannot move a membership down here.
    if (isFamilyUpgradePath(method, parts)) {
      return await handleFamilyUpgrade({ actor, pool: pool as unknown as SqlPool, env });
    }
    if (isFamilyHoldPath(method, parts)) {
      return await handleFamilyHolds({ method, parts, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool, env });
    }
    if (isStaffFamilyHoldPath(method, parts)) {
      return await handleStaffFamilyHolds({
        method, parts, search: url.searchParams, actor, body: method === 'GET' ? {} : await readJson(), pool: pool as unknown as SqlPool,
      });
    }
    if (parts[0] === 'v1' && parts[1] === 'me' && parts[2] === 'billing') {
      const billingPool = pool as unknown as SqlPool;
      if (method === 'GET' && parts.length === 3) {
        return { status: 200, body: await memberBillingSummary(billingPool, { actor }) };
      }
      if (method === 'POST' && parts.length === 4 && parts[3] === 'pay') {
        const payBody = await readJson();
        return {
          status: 200,
          body: await payBalance(billingPool, env, { actor, amountCents: Number(payBody.amountCents) }),
        };
      }
    }
    if (parts[0] === 'v1' && parts[1] === 'desk' && parts[2] === 'productivity') {
      return handleProductivity({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        env,
      });
    }
    if (method === 'POST' && url.pathname === '/v1/desk/view-as') {
      return await startViewAs(pool as unknown as SqlPool, actor, await readJson());
    }
    if (parts[0] === 'v1' && parts[1] === 'desk') {
      return handleDesk({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        env,
      });
    }
    if (parts[0] === 'v1' && parts[1] === 'studio' && parts[2] === 'growth') {
      return await handleGrowth({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }
    if (parts[0] === 'v1' && parts[1] === 'studio') {
      return await handleStudio({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: await readJson(),
        pool: pool as unknown as SqlPool,
      });
    }

    if (method === 'POST' && url.pathname === '/v1/imports/gymdesk') {
      assertAdmin(actor);
      const fx = await loaders.loadFixtures();
      const summary = await importMembers(pool, fx.members, fx.profiles, fx.leads);
      return { status: 200, body: summary };
    }
    if (method === 'GET' && url.pathname === '/v1/imports/status') {
      assertStaff(actor);
      return { status: 200, body: { import: await latestImport(pool) } };
    }

    if (method === 'GET' && parts[0] === 'v1' && parts[1] === 'members' && parts[2] === 'search' && parts.length === 3) {
      return await searchMembersForDesk(pool, actor, {
        q: url.searchParams.get('q'),
        limit: url.searchParams.get('limit'),
        find: url.searchParams.get('find'),
        locationId: url.searchParams.get('locationId'),
        side: url.searchParams.get('side'),
        near: url.searchParams.get('near'),
        leads: url.searchParams.get('leads'),
      });
    }

    if (method === 'GET' && parts[0] === 'v1' && parts[1] === 'leads' && parts[2] === 'search' && parts.length === 3) {
      return await searchLeadsForDesk(pool, actor, {
        q: url.searchParams.get('q'),
        limit: url.searchParams.get('limit'),
      });
    }

    if (method === 'POST' && parts[0] === 'v1' && parts[1] === 'enroll' && parts[2] === 'link' && parts.length === 3) {
      return await issueEnrollLink(pool, actor, await readJson(), input.tokenSecret);
    }
    if (method === 'POST' && parts[0] === 'v1' && parts[1] === 'enroll' && parts[2] === 'from-lead' && parts.length === 3) {
      return await enrollFromLead(pool as unknown as SqlPool, actor, await readJson(), env);
    }
    if (method === 'POST' && parts[0] === 'v1' && parts[1] === 'enroll' && parts[2] === 'text-link' && parts.length === 3) {
      return await textEnrollLink(pool, actor, await readJson(), env);
    }

    if (method === 'GET' && url.pathname === '/v1/members') {
      const locationId = url.searchParams.get('locationId') || '';
      const portalScope = {
        origin: input.origin || '',
        referer: input.referer || '',
        portalHeader: input.portalHeader || '',
        scope: url.searchParams.get('scope'),
      };
      const familyActor = familyScopedMemberList(actor, portalScope)
        ? (familyHouseholdActor(actor) || { ...actor, role: 'guardian' as const, familyIds: [] })
        : actor;
      if (familyActor.role === 'guardian' || familyActor.role === 'member') {
        const rows = [];
        for (const familyId of familyActor.familyIds) {
          const fam = await getFamily(pool, familyId);
          for (const m of fam?.members || []) {
            const full = await getMember(pool, m.id);
            if (full && (!familyActor.memberId || familyActor.role !== 'member' || full.id === familyActor.memberId)) rows.push(full);
          }
        }
        const ranked = await attachPortalRanks(pool, rows);
        const scopes = await payersOf(pool as unknown as Queryable, familyActor, familyActor.familyIds);
        const bills = await billFamilies(pool, familyActor);
        return { status: 200, body: { members: ranked.map(r => memberView(r, familyActor, scopes.get(String(r.family_id)), bills)) } };
      }
      assertStaff(actor);
      const scopedLocation = locationId && locationId !== 'all' ? locationId : '';
      if (scopedLocation && !canSeeLocation(actor, scopedLocation)) {
        return { status: 200, body: { members: [] } };
      }
      const rows = await listMembers(pool, scopedLocation || undefined);
      // Also for an owner login that was narrowed to some schools.
      const visible = rows.filter(r => canSeeLocation(actor, r.location_id));
      const ranked = await attachPortalRanks(pool, visible);
      return { status: 200, body: { members: ranked.map(r => memberView(r, actor)) } };
    }

    if (method === 'GET' && parts[0] === 'v1' && parts[1] === 'members' && parts[2]) {
      const row = await getMember(pool, parts[2]);
      if (!row) return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
      if (!canSeeLocation(actor, row.location_id)) await assertStaffFamilyScope(pool as unknown as Queryable, actor, row.family_id);
      if (actor.role === 'member' && actor.memberId !== row.id) {
        return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
      }
      const [ranked] = await attachPortalRanks(pool, [row]);
      return { status: 200, body: memberView(ranked, actor, actor.role === 'guardian' ? await payerOf(pool as unknown as Queryable, actor, String(row.family_id)) : undefined, await billFamilies(pool, actor)) };
    }

    if (method === 'GET' && parts[0] === 'v1' && parts[1] === 'families' && parts[2]) {
      await assertStaffFamilyScope(pool as unknown as Queryable, actor, parts[2]);
      const fam = await getFamily(pool, parts[2]);
      if (!fam) return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
      const household = actor.role === 'guardian' || actor.role === 'member' ? await payerOf(pool as unknown as Queryable, actor, String(fam.id)) : null;
      // Also after a split has ended: one parent never reads the other one's address.
      const guardians = household?.split ? fam.guardians.filter((g: { id: string }) => g.id === household.selfId) : fam.guardians;
      const members = actor.role === 'member'
        ? fam.members.filter((m: { id: string }) => m.id === actor.memberId)
        : fam.members;
      return {
        status: 200,
        body: {
          id: fam.id,
          displayName: fam.display_name,
          ...(household?.split ? { otherGuardians: fam.guardians.length - guardians.length } : {}),
          guardians: guardians.map((g: { id: string; email: string; role: string }) => ({
            id: g.id, email: g.email, role: g.role,
          })),
          members,
        },
      };
    }

    if (method === 'POST' && url.pathname === '/v1/quotes') {
      const body = JSON.parse(await readBody() || '{}');
      const catalog = await loadCatalog(pool);
      const redemptions = await loadRedemptions(pool);
      const quote = quoteBooking({
        listPriceCents: body.listPriceCents,
        on: body.on,
        locationId: body.locationId,
        brand: body.brand,
        eventType: body.eventType || null,
        eventId: body.eventId || null,
        sessionId: body.sessionId || null,
        buyer: body.buyer,
        familyId: body.familyId || null,
        memberId: body.memberId || null,
        codes: body.codes || [],
        catalog,
        redemptions,
      });
      const processingFeeCents = await quoteProcessingFee(
        pool as unknown as SqlPool,
        String(body.locationId || ''),
        quote.dueCents,
        body.method,
      );
      return { status: 200, body: { ...quote, processingFeeCents, dueCents: quote.dueCents + processingFeeCents } };
    }

    if (method === 'POST' && url.pathname === '/v1/promo-codes') {
      assertAdmin(actor);
      const body = JSON.parse(await readBody() || '{}') as PromoCode;
      if (!body.code || !body.discountType) throw new CrmError(400, 'bad_code', 'code and discountType are required');
      const id = await savePromo(pool, body);
      return { status: 201, body: { id, code: body.code.toUpperCase() } };
    }

    if (method === 'POST' && url.pathname === '/v1/promo-redemptions') {
      assertStaff(actor);
      const body = JSON.parse(await readBody() || '{}');
      const catalog = await loadCatalog(pool);
      const redemptions = await loadRedemptions(pool);
      const quote = quoteBooking({ ...body, catalog, redemptions });
      await recordRedemptions(pool, quote.applied.map(a => ({
        code: a.code,
        familyId: body.familyId || null,
        memberId: body.memberId || null,
        bookingId: body.bookingId || null,
        chargeId: body.chargeId || null,
        discountCents: a.discountCents,
      })));
      return { status: 201, body: quote };
    }

    if (method === 'POST' && url.pathname === '/v1/payment-profiles/lookup') {
      assertStaff(actor);
      const body = JSON.parse(await readBody() || '{}');
      const fx = await loaders.loadFixtures();
      const sandbox: SandboxProfile[] = fx.profiles.filter(p => p.paymentProfileId).map(p => ({
        customerProfileId: p.customerProfileId,
        merchantCustomerId: p.merchantCustomerId,
        paymentProfiles: [{ customerPaymentProfileId: p.paymentProfileId!, brand: p.brand || '' }],
      }));
      const shape = buildGetCustomerProfileRequest({
        apiLoginId: 'sandbox-login',
        customerProfileId: body.customerProfileId,
      });
      const profile = getCustomerProfile(env, sandbox, body.customerProfileId);
      return { status: 200, body: { request: shape, profile } };
    }

    if (method === 'POST' && url.pathname === '/v1/charges/preview') {
      const body = JSON.parse(await readBody() || '{}');
      if (actor.role !== 'admin' && !actor.canFinance) throw new CrmError(403, 'forbidden', 'Finance access required.');
      // Preview only: build the request body and never submit, whatever the
      // charge flags are.
      const request = buildChargeProfileRequest({
        apiLoginId: 'sandbox-login',
        customerProfileId: body.customerProfileId,
        paymentProfileId: body.paymentProfileId,
        amountCents: body.amountCents,
        invoiceNumber: body.invoiceNumber,
      });
      const processingFeeCents = body.locationId
        ? await quoteProcessingFee(pool as unknown as SqlPool, String(body.locationId), Number(body.amountCents) || 0, body.method)
        : 0;
      return { status: 200, body: { submitted: false, request, processingFeeCents } };
    }

    if (method === 'POST' && url.pathname === '/v1/tasks/import') {
      assertAdmin(actor);
      const n = await importTasks(pool, await loaders.loadTasks());
      return { status: 200, body: { imported: n } };
    }
    if (method === 'GET' && url.pathname === '/v1/tasks') {
      assertStaff(actor);
      return { status: 200, body: { completions: await listTasks(pool, url.searchParams.get('staff') || undefined) } };
    }

    if (method === 'POST' && url.pathname === '/v1/staff-schedule/import') {
      assertAdmin(actor);
      const summary = await importSchedule(pool, await loaders.loadSchedule());
      return { status: 200, body: summary };
    }
    if (method === 'GET' && url.pathname === '/v1/ranks') {
      assertStaff(actor);
      const program = url.searchParams.get('program') || '';
      return {
        status: 200,
        body: {
          programs: PROGRAMS,
          ranks: program ? ranksForProgram(program) : ranksForProgram('songahm').concat(ranksForProgram('tiger'), ranksForProgram('mini_tiger'), ranksForProgram('goninja'), ranksForProgram('legacy'), ranksForProgram('ata_instructor'), ranksForProgram('mpk')),
        },
      };
    }
    if (method === 'GET' && url.pathname === '/v1/ranks/resolve') {
      assertStaff(actor);
      const resolved = resolveRank(url.searchParams.get('program') || '', url.searchParams.get('name') || '');
      if (!resolved) return { status: 404, body: { error: { code: 'not_found', message: 'No matching rank in that program.' } } };
      return { status: 200, body: resolved };
    }
    if (method === 'GET' && url.pathname === '/v1/cycles/active') {
      assertStaff(actor);
      return { status: 200, body: activeCycle(url.searchParams.get('asOf') || undefined) };
    }
    if (method === 'GET' && url.pathname === '/v1/curriculum') {
      assertStaff(actor);
      const overlays = (url.searchParams.get('overlays') || '').split(',').map(s => s.trim()).filter(Boolean);
      const found = curriculumForRank({
        program: url.searchParams.get('program') || '',
        rank: url.searchParams.get('rank') || '',
        asOf: url.searchParams.get('asOf') || undefined,
        locationId: url.searchParams.get('locationId'),
        overlays: overlays as Array<'legacy' | 'competition' | 'xma' | 'go_ninja'>,
      });
      if (!found) return { status: 404, body: { error: { code: 'not_found', message: 'No curriculum for that program and rank.' } } };
      return {
        status: 200,
        body: {
          ...found,
          sections: found.sections.map(section => ({
            ...section,
            lessons: section.lessons.map(lesson => presentLesson(lesson)),
          })),
        },
      };
    }
    if (method === 'GET' && url.pathname === '/v1/home/summary') {
      assertStaff(actor);
      try {
        return { status: 200, body: homeSummary(url.searchParams.get('scope') || 'all', url.searchParams.get('asOf') || '2026-11-24', url.searchParams.get('asOf') || chicagoToday()) };
      } catch (err) {
        return { status: 404, body: { error: { code: 'not_found', message: err instanceof Error ? err.message : 'Unknown scope.' } } };
      }
    }
    if (method === 'GET' && url.pathname === '/v1/reports/scheduled-tuition') {
      assertStaff(actor);
      try {
        const source = await loadTuitionSource(pool);
        const body = scheduledTuitionReport({
          ...source,
          locationId: url.searchParams.get('location_id') || url.searchParams.get('locationId') || 'all',
          months: normalizeMonths(url.searchParams.get('months')),
          asOf: url.searchParams.get('asOf') || '2026-11-24',
          allowedLocationIds: actor.role === 'admin' ? null : actor.locationIds,
        });
        return { status: 200, body };
      } catch (err) {
        if (err instanceof TuitionInputError) {
          return { status: err.status, body: { error: { code: err.code, message: err.message } } };
        }
        throw err;
      }
    }
    if (parts[0] === 'v1' && parts[1] === 'financials' && (parts[2] === 'quickbooks-export' || parts[2] === 'quickbooks-categories')) {
      const qbo = await handleQuickbooksHttp({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' ? {} : await readJson(),
        pool,
        env,
      });
      if (qbo) return qbo;
    }
    // Accounting export hub + sales-tax liability (accounting-export). ONE place to
    // pull the books for a date range + brand/location: a revenue + transactions
    // CSV, a BALANCED QuickBooks journal (download only — QBO stays offline), and
    // the sales-tax-collected-by-jurisdiction report an accountant files. Reuses the
    // QBO export engine, the financials CSV helper, and the ops-tax receipts
    // (read-only). Finance/admin only; writes nothing and never charges.
    if (isAccountingPath(method, parts)) {
      return await handleAccounting({
        method,
        parts,
        search: url.searchParams,
        actor,
        pool: pool as unknown as SqlPool,
        env,
      });
    }
    // Reports hub (reports) — READ-ONLY rolled-up reports: AR aging (open
    // receivable bucketed by age), attendance analytics (door check-in counts /
    // trend / per-member streaks), and a retention rollup (membership-status
    // share + at-risk students). GET /v1/reports/{ar-aging|attendance|retention}
    // (append .csv or ?format=csv for the CSV). Finance/admin + location scoped;
    // every query is a SELECT, so it needs NO feature flag and never charges a
    // card, calls a gateway, or writes a table.
    if (isReportsPath(method, parts)) {
      return await handleReports({
        parts,
        search: url.searchParams,
        actor,
        pool: pool as unknown as SqlPool,
      });
    }
    if (method === 'GET' && (url.pathname === '/v1/financials/summary' || (parts[0] === 'v1' && parts[1] === 'financials' && parts[2] === 'reports' && parts[3]))) {
      assertFinance(actor);
      const scope = url.searchParams.get('scope') || 'all';
      try { schoolsInScope(scope); }
      catch (err) {
        return { status: 404, body: { error: { code: 'not_found', message: err instanceof Error ? err.message : 'Unknown scope.' } } };
      }
      if (parts[2] === 'summary' && url.searchParams.get('view') === 'doing') {
        // Without a school, a login gets the schools it may see. A school or brand it names is checked the way the summary is.
        if (url.searchParams.has('scope') && !scopeAllowed(actor, scope)) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
        return { status: 200, body: await howWeAreDoing(pool as unknown as SqlPool, actor!, { range: url.searchParams.get('range'), scope: url.searchParams.get('scope'), list: url.searchParams.get('list') }) };
      }
      if (!scopeAllowed(actor, scope)) throw new CrmError(403, 'forbidden', 'That scope is outside your schools.');
      const query = {
        scope,
        period: (url.searchParams.get('period') || 'month') as 'month' | 'last' | 'ytd' | 'custom',
        asOf: url.searchParams.get('asOf') || chicagoToday(),
        compare: (url.searchParams.get('compare') || 'prev_month') as 'none' | 'prev_month' | 'prev_year',
        from: url.searchParams.get('from') || undefined,
        through: url.searchParams.get('through') || undefined,
      };
      try {
        if (parts[2] === 'reports') return { status: 200, body: financialReport(parts[3], query) };
        return { status: 200, body: await liveFinancialsSummary(pool as unknown as SqlPool, actor, query, env) };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown report.';
        const missing = /Unknown report/.test(message);
        return { status: missing ? 404 : 500, body: { error: { code: missing ? 'not_found' : 'error', message } } };
      }
    }
    if (parts[0] === 'v1' && parts[1] === 'growth') {
      const growth = await handleGrowthHttp({
        method,
        parts,
        search: url.searchParams,
        actor,
        body: method === 'GET' || method === 'HEAD' ? {} : await readJson(),
        pool,
      });
      if (growth) return growth;
    }
    if (method === 'POST' && url.pathname === '/v1/payments/retry-preview') {
      assertStaff(actor);
      const body = JSON.parse(await readBody() || '{}');
      return { status: 200, body: previewPaymentRetry(String(body.invoiceId || '')) };
    }

    if (method === 'GET' && url.pathname === '/v1/staff-schedule') {
      assertStaff(actor);
      const shifts = await listShifts(pool, url.searchParams.get('staff') || undefined);
      const minutes = shifts.reduce((s, sh) => {
        const [shH, shM] = String(sh.start_local).slice(0, 5).split(':').map(Number);
        const [eh, em] = String(sh.end_local).slice(0, 5).split(':').map(Number);
        return s + ((eh * 60 + em) - (shH * 60 + shM));
      }, 0);
      return { status: 200, body: { shifts, scheduledMinutes: minutes } };
    }

    return { status: 404, body: { error: { code: 'not_found', message: 'Not found.' } } };
  } catch (err) {
    return fail(err);
  }
}
