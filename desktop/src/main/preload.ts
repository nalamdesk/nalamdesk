import { contextBridge, ipcRenderer } from 'electron';

console.log('Preload script loaded!');
contextBridge.exposeInMainWorld('electron', {
    login: (credentials: { username: string; password: string; facilityId?: number }) => ipcRenderer.invoke('auth:login', credentials),
    logout: () => ipcRenderer.invoke('auth:logout'),
    getFacilities: () => ipcRenderer.invoke('auth:getFacilities'),
    switchFacility: (facilityId: number) => ipcRenderer.invoke('auth:switchFacility', facilityId),
    getAppVersion: () => ipcRenderer.invoke('app:getVersion'),
    checkSetup: () => ipcRenderer.invoke('auth:checkSetup'),
    getRecoveryStatus: () => ipcRenderer.invoke('auth:getRecoveryStatus'),
    restoreSystemBackup: (request: { path: string; recoveryCode: string; currentAdminPassword?: string }) => ipcRenderer.invoke('auth:restoreSystemBackup', request),
    setup: (data: any) => ipcRenderer.invoke('auth:setup', data),
    recover: (data: any) => ipcRenderer.invoke('auth:recover', data),
    acknowledgeRecoveryCode: (recoveryCode: string) => ipcRenderer.invoke('auth:acknowledgeRecoveryCode', { recoveryCode }),
    regenerateRecoveryCode: (password: string) => ipcRenderer.invoke('auth:regenerateRecoveryCode', { password }),
    rotateDeviceEnvelope: (currentPassword: string) => ipcRenderer.invoke('auth:rotateDeviceEnvelope', { currentPassword }),
    changeLoginPassword: (data: { currentPassword: string; newPassword: string }) => ipcRenderer.invoke('auth:changeLoginPassword', data),
    connectToServer: (data: { serverUrl: string; code: string; deviceName: string }) => ipcRenderer.invoke('client:join', data),
    hostedOrganisation: {
        available: () => ipcRenderer.invoke('hosted:available'),
        connect: (data: { address: string }) => ipcRenderer.invoke('hosted:connect', data)
    },
    resetUserPassword: (data: { targetUserId: number; currentAdminPassword: string; temporaryPassword: string }) => ipcRenderer.invoke('auth:resetUserPassword', data),
    // ...
    billing: {
        available: () => ipcRenderer.invoke('billing:available'),
        status: () => ipcRenderer.invoke('billing:status'),
        checkout: (data: { plan: 'starter' | 'pro', period: 'month' | 'year' }) => ipcRenderer.invoke('billing:checkout', data)
    },
    cloudBackup: {
        status: () => ipcRenderer.invoke('cloudBackup:status'),
        enable: (data: { recoveryCode: string, clinicName: string, phone: string }) => ipcRenderer.invoke('cloudBackup:enable', data),
        disable: () => ipcRenderer.invoke('cloudBackup:disable'),
        available: () => ipcRenderer.invoke('cloudBackup:available'),
        listCopies: (data: { recoveryCode: string }) => ipcRenderer.invoke('cloudBackup:listCopies', data),
        downloadCopy: (data: { recoveryCode: string, versionId: string }) => ipcRenderer.invoke('cloudBackup:downloadCopy', data)
    },
    backup: {
        selectPath: () => ipcRenderer.invoke('backup:selectPath'),
        selectRestoreBundle: () => ipcRenderer.invoke('backup:selectRestoreBundle'),
        useDefaultPath: () => ipcRenderer.invoke('backup:useDefaultPath'),
        runNow: () => ipcRenderer.invoke('backup:runNow'),
        listSystemBackups: () => ipcRenderer.invoke('backup:listSystemBackups'),
        getLocalBackupHealth: () => ipcRenderer.invoke('backup:getLocalBackupHealth'),
    },
    db: {
        getPatients: (query: string, includeArchived?: boolean, limit?: number) => ipcRenderer.invoke('db:getPatients', query, includeArchived ?? false, limit),
        findDuplicateCandidates: (input: any) => ipcRenderer.invoke('db:findDuplicateCandidates', input),
        previewPatientMerge: (input: any) => ipcRenderer.invoke('db:previewPatientMerge', input),
        mergePatients: (input: any) => ipcRenderer.invoke('db:mergePatients', input),
        unmergePatients: (duplicateId: number) => ipcRenderer.invoke('db:unmergePatients', duplicateId),
        getInvoice: (id: number) => ipcRenderer.invoke('db:getInvoice', id),
        getVisitInvoices: (visitId: number) => ipcRenderer.invoke('db:getVisitInvoices', visitId),
        getBillingVisits: (filter: any) => ipcRenderer.invoke('db:getBillingVisits', filter),
        createInvoice: (input: any) => ipcRenderer.invoke('db:createInvoice', input),
        recordPayment: (input: any) => ipcRenderer.invoke('db:recordPayment', input),
        refundPayment: (input: any) => ipcRenderer.invoke('db:refundPayment', input),
        voidInvoice: (input: any) => ipcRenderer.invoke('db:voidInvoice', input),
        getDailyClose: (date: string) => ipcRenderer.invoke('db:getDailyClose', date),
        getPracticeReport: (input: { from: string; to: string }) => ipcRenderer.invoke('db:getPracticeReport', input),
        getMyNotifications: () => ipcRenderer.invoke('db:getMyNotifications'),
        markNotificationsRead: (input?: { id?: number }) => ipcRenderer.invoke('db:markNotificationsRead', input),
        getFollowUps: (input?: { through?: string }) => ipcRenderer.invoke('db:getFollowUps', input),
        getLabOrders: (patientId: number) => ipcRenderer.invoke('db:getLabOrders', patientId),
        saveLabResults: (input: any) => ipcRenderer.invoke('db:saveLabResults', input),
        cancelLabOrder: (input: { orderId: number; reason: string }) => ipcRenderer.invoke('db:cancelLabOrder', input),
        markLabResultsEnteredInError: (input: { orderId: number; reason: string }) => ipcRenderer.invoke('db:markLabResultsEnteredInError', input),
        getStock: () => ipcRenderer.invoke('db:getStock'),
        receiveStock: (input: any) => ipcRenderer.invoke('db:receiveStock', input),
        adjustStock: (input: any) => ipcRenderer.invoke('db:adjustStock', input),
        setReorderLevel: (input: any) => ipcRenderer.invoke('db:setReorderLevel', input),
        getDispensePlan: (visitId: number) => ipcRenderer.invoke('db:getDispensePlan', visitId),
        dispenseVisit: (input: any) => ipcRenderer.invoke('db:dispenseVisit', input),
        closeFollowUp: (input: { id: number; status: 'done' | 'dismissed'; reason?: string }) => ipcRenderer.invoke('db:closeFollowUp', input),
        getPatientById: (id: number) => ipcRenderer.invoke('db:getPatientById', id),
        savePatient: (patient: any) => ipcRenderer.invoke('db:savePatient', patient),
        deletePatient: (id: number) => ipcRenderer.invoke('db:deletePatient', id),
        getVisits: (patientId: number) => ipcRenderer.invoke('db:getVisits', patientId),
        getAllVisits: (limit: number, filter?: { query?: string; date?: string }) => ipcRenderer.invoke('db:getAllVisits', limit, filter),
        saveVisit: (visit: any) => ipcRenderer.invoke('db:saveVisit', visit),
        getVisitPrescriptions: (visitId: number) => ipcRenderer.invoke('db:getVisitPrescriptions', visitId),
        cancelPrescription: (input: any) => ipcRenderer.invoke('db:cancelPrescription', input),
        recordPrescriptionPrint: (input: any) => ipcRenderer.invoke('db:recordPrescriptionPrint', input),
        beginConsultation: (input: any) => ipcRenderer.invoke('db:beginConsultation', input),
        getActiveConsultation: (patientId: number) => ipcRenderer.invoke('db:getActiveConsultation', patientId),
        saveConsultationProgress: (input: any) => ipcRenderer.invoke('db:saveConsultationProgress', input),
        completeConsultation: (input: any) => ipcRenderer.invoke('db:completeConsultation', input),
        postponeConsultation: (input: any) => ipcRenderer.invoke('db:postponeConsultation', input),
        resumeConsultation: (input: any) => ipcRenderer.invoke('db:resumeConsultation', input),
        beginNextConsultation: (input: any) => ipcRenderer.invoke('db:beginNextConsultation', input),
        deleteVisit: (id: number) => ipcRenderer.invoke('db:deleteVisit', id),
        getSettings: () => ipcRenderer.invoke('db:getSettings'),
        getPublicSettings: () => ipcRenderer.invoke('db:getPublicSettings'),
        saveSettings: (settings: any) => ipcRenderer.invoke('db:saveSettings', settings),
        getDashboardStats: () => ipcRenderer.invoke('db:getDashboardStats'),
        getDoctors: () => ipcRenderer.invoke('db:getDoctors'),
        getVitals: (patientId: number) => ipcRenderer.invoke('db:getVitals', patientId),
        getEncounterVitals: (encounterId: number) => ipcRenderer.invoke('db:getEncounterVitals', encounterId),
        getVitalsHistory: (patientId: number, visitId?: number) => ipcRenderer.invoke('db:getVitalsHistory', patientId, visitId),
        saveVitals: (vitals: any) => ipcRenderer.invoke('db:saveVitals', vitals),
        // Users
        getUsers: () => ipcRenderer.invoke('db:getUsers'),
        saveUser: (user: any) => ipcRenderer.invoke('db:saveUser', user),
        deleteUser: (id: number) => ipcRenderer.invoke('db:deleteUser', id),
        // Queue
        getQueue: () => ipcRenderer.invoke('db:getQueue'),
        getQueueBoard: () => ipcRenderer.invoke('db:getQueueBoard'),
        getQueueHistory: (date: string) => ipcRenderer.invoke('db:getQueueHistory', date),
        addToQueue: (data: { patientId: number, priority?: number, urgency?: string, triage_notes?: string }) => ipcRenderer.invoke('db:addToQueue', data),
        reassessQueueTriage: (data: { queueId: number; urgency: string; reason: string }) => ipcRenderer.invoke('db:reassessQueueTriage', data),
        getQueueTriageHistory: (queueId: number) => ipcRenderer.invoke('db:getQueueTriageHistory', queueId),
        updateQueueStatus: (data: { id: number, status: string }) => ipcRenderer.invoke('db:updateQueueStatus', data),
        updateQueueStatusByPatientId: (data: { patientId: number, status: string }) => ipcRenderer.invoke('db:updateQueueStatusByPatientId', data),
        removeFromQueue: (input: number | { id: number; reason?: string }) => ipcRenderer.invoke('db:removeFromQueue', input as any),
        // Clinical Safety & Longitudinal Records
        getAllergies: (patientId: number) => ipcRenderer.invoke('db:getAllergies', patientId),
        saveAllergy: (allergy: any) => ipcRenderer.invoke('db:saveAllergy', allergy),
        deleteAllergy: (id: number) => ipcRenderer.invoke('db:deleteAllergy', id),
        getConditions: (patientId: number) => ipcRenderer.invoke('db:getConditions', patientId),
        saveCondition: (condition: any) => ipcRenderer.invoke('db:saveCondition', condition),
        deleteCondition: (id: number) => ipcRenderer.invoke('db:deleteCondition', id),
        getMedications: (patientId: number) => ipcRenderer.invoke('db:getMedications', patientId),
        saveMedication: (medication: any) => ipcRenderer.invoke('db:saveMedication', medication),
        deleteMedication: (id: number) => ipcRenderer.invoke('db:deleteMedication', id),
        getPatientSafetyContext: (patientId: number) => ipcRenderer.invoke('db:getPatientSafetyContext', patientId),
        // Audit
        getAuditLogs: (limit: number) => ipcRenderer.invoke('db:getAuditLogs', limit),
        // Appointment Requests
        getAppointmentRequests: () => ipcRenderer.invoke('db:getAppointmentRequests'),
        updateAppointmentRequestStatus: (data: { id: string, status: string }) => ipcRenderer.invoke('db:updateAppointmentRequestStatus', data),
        // Appointments
        getAppointments: (date: string) => ipcRenderer.invoke('db:getAppointments', date),
        getAppointmentsByPatient: (patientId: number) => ipcRenderer.invoke('db:getAppointmentsByPatient', patientId),
        saveAppointment: (appt: any) => ipcRenderer.invoke('db:saveAppointment', appt),
        transitionAppointment: (input: { id: number; to: string; reason?: string; date?: string; time?: string }) => ipcRenderer.invoke('db:transitionAppointment', input),
        getAppointmentHistory: (id: number) => ipcRenderer.invoke('db:getAppointmentHistory', id),
        getAppointmentByVisit: (visitId: number) => ipcRenderer.invoke('db:getAppointmentByVisit', visitId),
        detectConflicts: (input: { doctorId?: number; date?: string; time?: string; excludeId?: number }) => ipcRenderer.invoke('db:detectConflicts', input),
        checkInAppointment: (id: number) => ipcRenderer.invoke('db:checkInAppointment', id),
        fulfillAppointment: (input: { id: number; visitId: number }) => ipcRenderer.invoke('db:fulfillAppointment', input),
        searchConditions: (query: string, limit?: number) => ipcRenderer.invoke('db:searchConditions', query, limit),
        searchMedicines: (query: string, limit?: number) => ipcRenderer.invoke('db:searchMedicines', query, limit),
        createCondition: (input: any) => ipcRenderer.invoke('db:createCondition', input),
        createMedicine: (input: any) => ipcRenderer.invoke('db:createMedicine', input),
        getConditionMedPresets: (conditionId: number) => ipcRenderer.invoke('db:getConditionMedPresets', conditionId),
        listConditions: (includeRetired?: boolean) => ipcRenderer.invoke('db:listConditions', includeRetired),
        listMedicines: (includeRetired?: boolean) => ipcRenderer.invoke('db:listMedicines', includeRetired),
        updateCondition: (input: any) => ipcRenderer.invoke('db:updateCondition', input),
        updateMedicine: (input: any) => ipcRenderer.invoke('db:updateMedicine', input),
        retireCondition: (id: number) => ipcRenderer.invoke('db:retireCondition', id),
        retireMedicine: (id: number) => ipcRenderer.invoke('db:retireMedicine', id),
        replaceConditionMedPresets: (input: any) => ipcRenderer.invoke('db:replaceConditionMedPresets', input),
        // ABDM gateway (M1): config, secrets, connectivity, health IDs, share tokens
        abdmGetConfig: () => ipcRenderer.invoke('db:abdmGetConfig'),
        abdmSaveConfig: (config: any) => ipcRenderer.invoke('db:abdmSaveConfig', config),
        abdmTestConnectivity: () => ipcRenderer.invoke('db:abdmTestConnectivity'),
        abdmAbhaRequestOtp: (input: any) => ipcRenderer.invoke('db:abdmAbhaRequestOtp', input),
        abdmAbhaConfirmOtp: (input: any) => ipcRenderer.invoke('db:abdmAbhaConfirmOtp', input),
        abdmAbhaRequestLoginOtp: (input: any) => ipcRenderer.invoke('db:abdmAbhaRequestLoginOtp', input),
        abdmAbhaConfirmLoginOtp: (input: any) => ipcRenderer.invoke('db:abdmAbhaConfirmLoginOtp', input),
        abdmAbhaContactOtp: (input: any) => ipcRenderer.invoke('db:abdmAbhaContactOtp', input),
        abdmAbhaVerifyContact: (input: any) => ipcRenderer.invoke('db:abdmAbhaVerifyContact', input),
        abdmAbhaSuggest: (input: any) => ipcRenderer.invoke('db:abdmAbhaSuggest', input),
        abdmAbhaSetAddress: (input: any) => ipcRenderer.invoke('db:abdmAbhaSetAddress', input),
        abdmAbhaFindByMobile: (input: any) => ipcRenderer.invoke('db:abdmAbhaFindByMobile', input),
        abdmAbhaFoundOtp: (input: any) => ipcRenderer.invoke('db:abdmAbhaFoundOtp', input),
        abdmHiuGetPublicKey: () => ipcRenderer.invoke('db:abdmHiuGetPublicKey'),
        abdmHiuRequestConsent: (input: any) => ipcRenderer.invoke('db:abdmHiuRequestConsent', input),
        abdmHiuGetConsents: (input: any) => ipcRenderer.invoke('db:abdmHiuGetConsents', input),
        abdmHiuFetchRecords: (input: any) => ipcRenderer.invoke('db:abdmHiuFetchRecords', input),
        abdmHipLinkVisit: (input: any) => ipcRenderer.invoke('db:abdmHipLinkVisit', input),
        abdmHiuGetExternalRecords: (input: any) => ipcRenderer.invoke('db:abdmHiuGetExternalRecords', input),
        abdmHiuClearExternalRecords: (input: any) => ipcRenderer.invoke('db:abdmHiuClearExternalRecords', input),
        getUserOverrides: (userId: number) => ipcRenderer.invoke('db:getUserOverrides', userId),
        saveUserOverride: (input: any) => ipcRenderer.invoke('db:saveUserOverride', input),
        deleteUserOverride: (input: any) => ipcRenderer.invoke('db:deleteUserOverride', input),
        getFacilityAdmin: () => ipcRenderer.invoke('db:getFacilityAdmin'),
        saveFacility: (input: any) => ipcRenderer.invoke('db:saveFacility', input),
        setFacilityActive: (input: any) => ipcRenderer.invoke('db:setFacilityActive', input),
        saveDepartment: (input: any) => ipcRenderer.invoke('db:saveDepartment', input),
        setDepartmentActive: (input: any) => ipcRenderer.invoke('db:setDepartmentActive', input),
        grantFacilityRole: (input: any) => ipcRenderer.invoke('db:grantFacilityRole', input),
        revokeFacilityRole: (input: any) => ipcRenderer.invoke('db:revokeFacilityRole', input),
        setOrgAdmin: (input: any) => ipcRenderer.invoke('db:setOrgAdmin', input),
        getAllRoles: () => ipcRenderer.invoke('db:getAllRoles'),
        saveRole: (input: any) => ipcRenderer.invoke('db:saveRole', input),
        deleteRole: (name: string) => ipcRenderer.invoke('db:deleteRole', name),
        archivePatient: (input: any) => ipcRenderer.invoke('db:archivePatient', input),
        unarchivePatient: (id: number) => ipcRenderer.invoke('db:unarchivePatient', id),
        getArchivedPatients: () => ipcRenderer.invoke('db:getArchivedPatients'),
        markVisitEnteredInError: (input: any) => ipcRenderer.invoke('db:markVisitEnteredInError', input),
        purgeUser: (id: number) => ipcRenderer.invoke('db:purgeUser', id),
        getIdentifiers: (patientId: number) => ipcRenderer.invoke('db:getIdentifiers', patientId),
        saveIdentifier: (input: { patientId: number; system: string; typeCode?: string; value: string; isPrimary?: boolean }) => ipcRenderer.invoke('db:saveIdentifier', input),
        deleteIdentifier: (id: number) => ipcRenderer.invoke('db:deleteIdentifier', id),
        getDemoSeedState: () => ipcRenderer.invoke('db:getDemoSeedState'),
        seedDemoData: () => ipcRenderer.invoke('db:seedDemoData'),
        clearDemoData: () => ipcRenderer.invoke('db:clearDemoData'),
        abdmHiuImportMedication: (input: any) => ipcRenderer.invoke('db:abdmHiuImportMedication', input),
        abdmAbhaLookup: (input: any) => ipcRenderer.invoke('db:abdmAbhaLookup', input),
        abdmAbhaCard: (input: any) => ipcRenderer.invoke('db:abdmAbhaCard', input),
        abdmLinkAbha: (input: any) => ipcRenderer.invoke('db:abdmLinkAbha', input),
        findPatientByAbha: (input: any) => ipcRenderer.invoke('db:findPatientByAbha', input),
        abdmGetShareTokens: () => ipcRenderer.invoke('db:abdmGetShareTokens'),
        abdmGetInbox: () => ipcRenderer.invoke('db:abdmGetInbox'),
        abdmAckInbox: (input: any) => ipcRenderer.invoke('db:abdmAckInbox', input),
        abdmTransferBundle: (input: any) => ipcRenderer.invoke('db:abdmTransferBundle', input),
        abdmAcceptShareToken: (input: any) => ipcRenderer.invoke('db:abdmAcceptShareToken', input),
        abdmAcceptShareTokenAndCheckIn: (input: any) => ipcRenderer.invoke('db:abdmAcceptShareTokenAndCheckIn', input),
        abdmSimulateShare: () => ipcRenderer.invoke('db:abdmSimulateShare')
    },
    updates: {
        check: (opts?: { source?: 'startup' | 'manual' }) => ipcRenderer.invoke('updates:check', opts),
        download: () => ipcRenderer.invoke('updates:download'),
        install: () => ipcRenderer.invoke('updates:install'),
        cancel: () => ipcRenderer.invoke('updates:cancel'),
        getStatus: () => ipcRenderer.invoke('updates:status'),
        onEvent: (callback: (status: any) => void) => {
            const listener = (_event: unknown, status: any) => callback(status);
            ipcRenderer.on('updates:event', listener);
            return () => ipcRenderer.removeListener('updates:event', listener);
        }
    },
    cloud: {
        getStatus: () => ipcRenderer.invoke('cloud:getStatus'),
        listFacilities: () => ipcRenderer.invoke('cloud:listFacilities'),
        requestPairing: (data: { hfrId: string, label: string }) => ipcRenderer.invoke('cloud:requestPairing', data),
        cancelPairing: () => ipcRenderer.invoke('cloud:cancelPairing'),
        activatePairing: (data: { code: string }) => ipcRenderer.invoke('cloud:activatePairing', data),
        forgetPairing: () => ipcRenderer.invoke('cloud:forgetPairing'),
        enableListing: (data: { name: string, city: string, specialty?: string }) => ipcRenderer.invoke('cloud:enableListing', data),
        disableListing: () => ipcRenderer.invoke('cloud:disableListing'),
        syncNow: () => ipcRenderer.invoke('cloud:syncNow'),
        publishSlots: (slots: any, dates: string[]) => ipcRenderer.invoke('cloud:publishSlots', slots, dates),
        getPublishedSlots: (date: string) => ipcRenderer.invoke('cloud:getPublishedSlots', date),
        getBookingProfile: () => ipcRenderer.invoke('cloud:getBookingProfile'),
        saveBookingProfile: (profile: unknown) => ipcRenderer.invoke('cloud:saveBookingProfile', profile),
        decide: (data: { ref: string, decision: 'accepted' | 'declined', date?: string, time?: string }) => ipcRenderer.invoke('cloud:decide', data),
        onPairingChanged: (callback: (status: any) => void) => {
            const listener = (_event: unknown, status: any) => callback(status);
            ipcRenderer.on('cloud:pairingChanged', listener);
            return () => ipcRenderer.removeListener('cloud:pairingChanged', listener);
        },
        onNewRequests: (callback: (data: { count: number }) => void) => {
            const listener = (_event: unknown, data: any) => callback(data);
            ipcRenderer.on('cloud:newRequests', listener);
            return () => ipcRenderer.removeListener('cloud:newRequests', listener);
        },
        onAbdmShare: (callback: () => void) => {
            const listener = () => callback();
            ipcRenderer.on('abdm:shareReceived', listener);
            return () => ipcRenderer.removeListener('abdm:shareReceived', listener);
        }
    },
    events: {
        // Live changes (#193 topics) from this computer and from joined
        // computers, so open pages refresh without polling. Topics only.
        onEvent: (callback: (event: { id: number; topic: string; at: number; method?: string }) => void) => {
            const listener = (_event: unknown, payload: any) => callback(payload);
            ipcRenderer.on('events:server', listener);
            return () => ipcRenderer.removeListener('events:server', listener);
        }
    },
    // The optional AI add-on, on this computer only.
    ai: {
        status: () => ipcRenderer.invoke('ai:status'),
        install: () => ipcRenderer.invoke('ai:install'),
        cancel: () => ipcRenderer.invoke('ai:cancel'),
        remove: () => ipcRenderer.invoke('ai:remove'),
        summariseVisits: (patientId: number) => ipcRenderer.invoke('ai:summariseVisits', patientId)
    },
    clipboard: {
        writeText: (text: string) => ipcRenderer.invoke('clipboard:writeText', text)
    },

    utils: {
        openExternal: (url: string) => ipcRenderer.invoke('utils:openExternal', url),
        getLocalIp: () => ipcRenderer.invoke('utils:getLocalIp'),
        getRuntimeInfo: () => ipcRenderer.invoke('utils:getRuntimeInfo')
    }
});
