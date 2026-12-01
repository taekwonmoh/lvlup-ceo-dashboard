/* Generated from crm/ui/task-pool.json. Edit that file, then regenerate this wrapper. */
(function (root) {
  root.LvlupTaskPoolData = {
  "categoryWeights": {
    "atRisk": 5,
    "upgrades": 5,
    "trial": 4,
    "outreach": 4,
    "cleaning": 3,
    "social": 2,
    "other": 1,
    "booster": 5,
    "repair": 3
  },
  "tasks": [
    {
      "id": "opening",
      "title": "Open the school",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "stoplight",
      "title": "Reach 2 students on the stoplight",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 12,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "signal": "at-risk"
    },
    {
      "id": "rosters",
      "title": "Check today rosters",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "ph_bathroom",
      "title": "Bathroom photo",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 5,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "weekdays": [
        1
      ]
    },
    {
      "id": "ph_floor",
      "title": "Training floor photo",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "closing",
      "title": "Close the school",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "j_wetmop",
      "title": "Wet-mop the floor",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 15,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "school": "deforest",
      "weekdays": [
        1
      ]
    },
    {
      "id": "j_greenmachine",
      "title": "Run the green machine",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "school": "deforest",
      "weekdays": [
        4
      ]
    },
    {
      "id": "j_spray",
      "title": "Spray-mop the floor",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "LVLUP daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "school": "deforest",
      "weekdays": [
        1,
        2,
        3,
        4,
        5
      ]
    },
    {
      "id": "gn_opening",
      "title": "Open Go Ninja",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "Go Ninja daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_floor",
      "title": "Gym floor",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "Go Ninja daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_closing",
      "title": "Close Go Ninja",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "Go Ninja daily",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "fd_messages",
      "title": "Clear today inbox",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_followups",
      "title": "Log follow-ups",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_notify_msk",
      "title": "Flag membership issues for the lead",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_retail",
      "title": "Fulfill pending retail orders",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_gear",
      "title": "Help with gear and retail",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_lobby",
      "title": "Reset the lobby",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 12,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_bathroom",
      "title": "Bathroom photo",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 5,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "weekdays": [
        2,
        3,
        4,
        5,
        6
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_next_shift",
      "title": "Write the shift handoff",
      "category": "other",
      "weightKey": "other",
      "minutes": 5,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fd_dust_proshop",
      "title": "Dust the pro shop",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "school": "waunakee",
      "brand": "lvlup"
    },
    {
      "id": "fd_lobby_floors",
      "title": "Maintain the lobby and hallway floors",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 10,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "school": "waunakee",
      "brand": "lvlup"
    },
    {
      "id": "fd_lobby_windows",
      "title": "Clean the lobby windows",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 8,
      "cadence": "daily",
      "list": "daily",
      "source": "Front desk daily",
      "roles": [
        "frontdesk"
      ],
      "school": "waunakee",
      "brand": "lvlup"
    },
    {
      "id": "schedule",
      "title": "Confirm this week coverage",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "ph_announce",
      "title": "Refresh announcements",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "ph_station",
      "title": "Clean the instructor station",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "ph_signage",
      "title": "Event signage",
      "category": "social",
      "weightKey": "social",
      "minutes": 8,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "mop_mats",
      "title": "Wet-mop the mats",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "dots",
      "title": "Inspect floor dots",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "supplies",
      "title": "Check supplies and log restocks",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "ownerKind": "ordering",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "ad_invites",
      "title": "Invite 2 students to AD",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "lifelinks",
      "title": "Award LifeLink clips",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "bday_report",
      "title": "Invite birthday families",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead",
        "frontdesk"
      ]
    },
    {
      "id": "events_promote",
      "title": "Promote this week events in class",
      "category": "social",
      "weightKey": "social",
      "minutes": 8,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "mia_report",
      "title": "Book booster lessons for at-risk students",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "signal": "at-risk"
    },
    {
      "id": "lead_audit",
      "title": "Clear leads older than 48 hours",
      "category": "outreach",
      "weightKey": "trial",
      "minutes": 12,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "signal": "trial"
    },
    {
      "id": "new_checkin",
      "title": "Call this week 30-day students",
      "category": "outreach",
      "weightKey": "trial",
      "minutes": 12,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "signal": "trial"
    },
    {
      "id": "social_plan",
      "title": "Plan next week social posts",
      "category": "social",
      "weightKey": "social",
      "minutes": 20,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "pto_review",
      "title": "Action pending time-off",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "lead",
        "ops"
      ]
    },
    {
      "id": "post_schedule",
      "title": "Publish next week schedule",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "lead",
        "ops"
      ]
    },
    {
      "id": "dust_displays",
      "title": "Display dusting",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "everyWeeks": 8,
      "from": "2026-11-09"
    },
    {
      "id": "cc_content",
      "title": "Capture content",
      "category": "social",
      "weightKey": "social",
      "minutes": 25,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ]
    },
    {
      "id": "lvlup_garbage",
      "title": "Take out all LVLUP garbage",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "LVLUP weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "m_party_reset",
      "title": "Friday event prep",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Go Ninja weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "m_party_cleanup",
      "title": "Party room breakdown",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Go Ninja weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "m_mop_mats",
      "title": "Mat maintenance",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Go Ninja weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_station",
      "title": "Clean the front desk and instructor station",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 12,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Go Ninja weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_signage",
      "title": "Event signage",
      "category": "social",
      "weightKey": "social",
      "minutes": 8,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Go Ninja weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "m_party_supplies",
      "title": "Check party supplies",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Go Ninja weekly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "fdw_inventory",
      "title": "Count the front-desk retail",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "ownerKind": "data",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fdw_restock",
      "title": "Restock the floor from the stockroom",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "ownerKind": "ordering",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fdw_lowstock",
      "title": "Log low stock",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "ownerKind": "data",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fdw_displays",
      "title": "Reset retail displays",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fdw_signage",
      "title": "Update front-desk signage",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fdw_backup",
      "title": "Data backup",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "ownerKind": "data",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fdw_lead_audit",
      "title": "Clear leads older than 48 hours",
      "category": "outreach",
      "weightKey": "trial",
      "minutes": 12,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "roles": [
        "frontdesk"
      ],
      "signal": "trial",
      "brand": "lvlup"
    },
    {
      "id": "fdw_new_checkin",
      "title": "Call this week 30-day students",
      "category": "outreach",
      "weightKey": "trial",
      "minutes": 12,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "roles": [
        "frontdesk"
      ],
      "signal": "trial",
      "brand": "lvlup"
    },
    {
      "id": "fdw_payroll",
      "title": "Review timesheets",
      "category": "owner",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "weekly",
      "list": "weekly",
      "source": "Front desk weekly",
      "ownerKind": "executive",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "lm_reviews",
      "title": "Google reviews",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "monthly",
      "list": "monthly",
      "source": "LVLUP monthly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "lm_checkin",
      "title": "Team check-in",
      "category": "other",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "monthly",
      "list": "monthly",
      "source": "LVLUP monthly",
      "roles": [
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "lm_sanitize",
      "title": "Deep sanitize",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 30,
      "cadence": "monthly",
      "list": "monthly",
      "source": "LVLUP monthly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fm_reviews",
      "title": "Google reviews",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Front desk monthly",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fm_gbp",
      "title": "Google Business Profile",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Front desk monthly",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "fm_par",
      "title": "Retail par-levels",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Front desk monthly",
      "ownerKind": "ordering",
      "roles": [
        "frontdesk"
      ],
      "brand": "lvlup"
    },
    {
      "id": "gn_event_promo",
      "title": "Event promotion",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Go Ninja monthly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_newsletter",
      "title": "Go Ninja newsletter",
      "category": "owner",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Go Ninja monthly",
      "ownerKind": "campaign",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_pno",
      "title": "Prep PNO activities",
      "category": "other",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Go Ninja monthly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_family",
      "title": "Family updates",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Go Ninja monthly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "gn_graduation",
      "title": "Prep graduation",
      "category": "other",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "monthly",
      "list": "monthly",
      "source": "Go Ninja monthly",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja"
    },
    {
      "id": "cc_w1_announce",
      "title": "Announce the new cycle theme",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "cc_w1_stoplight",
      "title": "Publish the cycle baseline stoplight",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "cc_w1_outreach",
      "title": "Reach students who did not test",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1,
      "signal": "at-risk"
    },
    {
      "id": "cc_w1_bbt",
      "title": "Send black belt testing requirements",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "cc_w2_retain",
      "title": "Plan and post a retention event",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "cc_w3_attn",
      "title": "Follow up with low-attendance students",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3,
      "signal": "at-risk"
    },
    {
      "id": "cc_w4_revenue",
      "title": "Plan and post a revenue event",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "cc_w5_attn",
      "title": "Follow up with low-attendance students",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5,
      "signal": "at-risk"
    },
    {
      "id": "cc_w6_tigers",
      "title": "Invite ready Tigers up",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "cc_w6_sparring",
      "title": "Contact new yellow belts about gear",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "cc_w8_sotc",
      "title": "Name Student of the Cycle",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "cc_bday",
      "title": "Book a party",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 0
    },
    {
      "id": "cc_upgrades",
      "title": "Upgrade 2 students to AD or Legacy",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 0
    },
    {
      "id": "cc_belts",
      "title": "Confirm testing inventory",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "ownerKind": "ordering",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 0
    },
    {
      "id": "cc_survey",
      "title": "Send the parent survey",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle checklist",
      "ownerKind": "campaign",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "fd_cc_parties",
      "title": "Book a party",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 0,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_events",
      "title": "Add cycle events to the dashboard",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 0,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_signage",
      "title": "Prep cycle signage",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 1,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_bday_blast",
      "title": "Send the cycle birthday invitations",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 1,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_tigers",
      "title": "Send Tiger move-up emails",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 4,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_yb",
      "title": "Send yellow belt gear emails",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 6,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_sotc_input",
      "title": "Share Student of the Cycle input",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 8,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_belts",
      "title": "Order testing gear",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "ownerKind": "ordering",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 0,
      "brand": "lvlup"
    },
    {
      "id": "fd_cc_photog",
      "title": "Book the testing photographer",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Front desk cycle checklist",
      "roles": [
        "frontdesk"
      ],
      "cycleWeek": 6,
      "brand": "lvlup"
    },
    {
      "id": "w1a1",
      "title": "Announce cycle theme and life skill",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1a2",
      "title": "Update curriculum videos",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1a3",
      "title": "Schedule holidays and events",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1s1",
      "title": "Reset the stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1s2",
      "title": "Run the baseline stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1s3",
      "title": "Outreach to non-testers from last cycle",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1,
      "signal": "at-risk"
    },
    {
      "id": "w1s4",
      "title": "Send black belt testing requirements",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1g1",
      "title": "Rack card audit",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1g2",
      "title": "Plan Bring a Buddy Day",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1c1",
      "title": "Deep clean mats and equipment",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w1r1",
      "title": "LVLUP dashboard updated",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 1
    },
    {
      "id": "w2a1",
      "title": "Update physical signage for the cycle",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2a2",
      "title": "Social highlight of new drills",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2a3",
      "title": "Plan and launch Parents Night Out",
      "category": "other",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2a4",
      "title": "Birthday parties check",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2a5",
      "title": "Enter new students into the membership site",
      "category": "owner",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "data",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2s1",
      "title": "Update the stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2s2",
      "title": "Continue outreach to non-testers",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2,
      "signal": "at-risk"
    },
    {
      "id": "w2s3",
      "title": "Celebrate students with great attendance",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2s4",
      "title": "Promote Parents Night Out and events",
      "category": "social",
      "weightKey": "social",
      "minutes": 8,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w2c1",
      "title": "Deep clean the front desk and lobby",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 2
    },
    {
      "id": "w3a1",
      "title": "Award Leadership and Legacy golden tickets",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3a2",
      "title": "Launch the retail promo",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3a3",
      "title": "Promote the upcoming Parents Night Out",
      "category": "social",
      "weightKey": "social",
      "minutes": 8,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3a4",
      "title": "Secure a community event",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3s1",
      "title": "Update the stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3s2",
      "title": "Run the student MIA report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3s3",
      "title": "Schedule booster lessons for at-risk students",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3,
      "signal": "at-risk"
    },
    {
      "id": "w3g1",
      "title": "Promote summer camps to current students",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3g2",
      "title": "Schedule the next school visit",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w3c1",
      "title": "Deep clean the lobby and pro shop",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 3
    },
    {
      "id": "w4a1",
      "title": "Update signage for testing and events",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "w4a2",
      "title": "Testing date reminder for families",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "w4a3",
      "title": "Close leadership upgrades",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "w4s1",
      "title": "Update the stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "w4s2",
      "title": "Attendance follow-up",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4,
      "signal": "at-risk"
    },
    {
      "id": "w4s3",
      "title": "Extra outreach to yellow-belt students",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "w4c1",
      "title": "Deep clean storage and instructor rooms",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 4
    },
    {
      "id": "w5a1",
      "title": "Testing reminder for families",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w5a2",
      "title": "Set a retention training event",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w5s1",
      "title": "Update the stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w5s2",
      "title": "Attendance follow-up",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5,
      "signal": "at-risk"
    },
    {
      "id": "w5s3",
      "title": "Extra outreach to yellow-belt students",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w5g1",
      "title": "Plan the referral drive",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "campaign",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w5g2",
      "title": "Add rack-card businesses",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w5c1",
      "title": "Tidy the school email inbox",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 5
    },
    {
      "id": "w6a1",
      "title": "Push leadership and extra classes",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6a2",
      "title": "Social post with testing prep tips",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6a3",
      "title": "Secure a community event",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6s1",
      "title": "Update the stoplight report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6s2",
      "title": "Push test registration",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6s3",
      "title": "Yellow and red outreach",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6,
      "signal": "at-risk"
    },
    {
      "id": "w6s4",
      "title": "Invite Tigers to beginners",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6s5",
      "title": "Email yellow belts about safety gear",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6c1",
      "title": "Deep clean the front desk and lobby",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w6r1",
      "title": "Record the testing percentage",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 6
    },
    {
      "id": "w7a1",
      "title": "Email testing requirements to red and black belts",
      "category": "upgrades",
      "weightKey": "upgrades",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 7
    },
    {
      "id": "w7a2",
      "title": "Choose Student of the Cycle",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 7
    },
    {
      "id": "w7s1",
      "title": "Confirm the test registration list",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 7
    },
    {
      "id": "w7s2",
      "title": "Outreach to unregistered families",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 7
    },
    {
      "id": "w7c1",
      "title": "Deep clean before testing",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 7
    },
    {
      "id": "w7r1",
      "title": "Record the final testing percentage",
      "category": "owner",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 7
    },
    {
      "id": "w8a1",
      "title": "Announce promotions",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "w8a2",
      "title": "Email families with results",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "w8a3",
      "title": "Collect feedback for the next cycle",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "w8s1",
      "title": "Confirm attendance of registered testers",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "w8s2",
      "title": "Support students during testing",
      "category": "other",
      "weightKey": "other",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "w8c1",
      "title": "Full school reset after testing",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "w8r1",
      "title": "Record testing results and promotions",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "LVLUP cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "lvlup",
      "cycleWeek": 8
    },
    {
      "id": "gnc_w1a1",
      "title": "Announce the new cycle theme",
      "category": "social",
      "weightKey": "social",
      "minutes": 8,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 1
    },
    {
      "id": "gnc_w1a2",
      "title": "Update class schedules",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 1
    },
    {
      "id": "gnc_w1s1",
      "title": "Check enrollment numbers",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 1
    },
    {
      "id": "gnc_w1c1",
      "title": "Deep clean mats and equipment",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 1
    },
    {
      "id": "gnc_w2a1",
      "title": "Update signage for the cycle",
      "category": "social",
      "weightKey": "social",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 2
    },
    {
      "id": "gnc_w2a2",
      "title": "Plan a community event",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 2
    },
    {
      "id": "gnc_w2s1",
      "title": "Follow up with absent students",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 2,
      "signal": "at-risk"
    },
    {
      "id": "gnc_w2c1",
      "title": "Deep clean the front desk and lobby",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 2
    },
    {
      "id": "gnc_w3a1",
      "title": "Launch a promo or special event",
      "category": "social",
      "weightKey": "social",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 3
    },
    {
      "id": "gnc_w3s1",
      "title": "Run the attendance report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 3
    },
    {
      "id": "gnc_w3s2",
      "title": "Reach out to at-risk students",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 3,
      "signal": "at-risk"
    },
    {
      "id": "gnc_w3c1",
      "title": "Deep clean the lobby and retail area",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 3
    },
    {
      "id": "gnc_w4a1",
      "title": "Review the event calendar",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 4
    },
    {
      "id": "gnc_w4s1",
      "title": "Attendance follow-up",
      "category": "outreach",
      "weightKey": "atRisk",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 4,
      "signal": "at-risk"
    },
    {
      "id": "gnc_w4c1",
      "title": "Deep clean storage rooms",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 4
    },
    {
      "id": "gnc_w5a1",
      "title": "Finalize upcoming event details",
      "category": "other",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 5
    },
    {
      "id": "gnc_w5s1",
      "title": "Send event reminders to families",
      "category": "social",
      "weightKey": "social",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 5
    },
    {
      "id": "gnc_w5c1",
      "title": "General cleaning and organization",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 5
    },
    {
      "id": "gnc_w6a1",
      "title": "Push enrollment and the referral campaign",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "ownerKind": "campaign",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 6
    },
    {
      "id": "gnc_w6s1",
      "title": "Follow up with trial attendees",
      "category": "outreach",
      "weightKey": "trial",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 6,
      "signal": "trial"
    },
    {
      "id": "gnc_w6c1",
      "title": "Deep clean the front desk and lobby",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 20,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 6
    },
    {
      "id": "gnc_w7a1",
      "title": "Prepare end-of-cycle notes for families",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 7
    },
    {
      "id": "gnc_w7s1",
      "title": "Final attendance check",
      "category": "other",
      "weightKey": "other",
      "minutes": 10,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 7
    },
    {
      "id": "gnc_w7c1",
      "title": "Deep clean the facility",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 7
    },
    {
      "id": "gnc_w8a1",
      "title": "Send the cycle recap to families",
      "category": "outreach",
      "weightKey": "outreach",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 8
    },
    {
      "id": "gnc_w8b2",
      "title": "Collect parent feedback",
      "category": "other",
      "weightKey": "other",
      "minutes": 12,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 8
    },
    {
      "id": "gnc_w8s1",
      "title": "Celebrate student achievements",
      "category": "other",
      "weightKey": "other",
      "minutes": 8,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 8
    },
    {
      "id": "gnc_w8c1",
      "title": "Full facility reset",
      "category": "cleaning",
      "weightKey": "cleaning",
      "minutes": 25,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 8
    },
    {
      "id": "gnc_w8r1",
      "title": "Cycle summary report",
      "category": "owner",
      "weightKey": "other",
      "minutes": 15,
      "cadence": "cycle",
      "list": "cycle",
      "source": "Go Ninja cycle grid",
      "ownerKind": "report",
      "roles": [
        "instructor",
        "lead"
      ],
      "brand": "goninja",
      "cycleWeek": 8
    }
  ]
};
})(typeof globalThis !== "undefined" ? globalThis : this);
