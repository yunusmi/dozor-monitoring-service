import XCTest

// Watch rules (M11) and the phone <-> watch payloads. Compiled into the extras test bundle (iOS), Foundation only.
final class WatchLogicTests: XCTestCase {
    private let base: Date = Date(timeIntervalSince1970: 1_800_000_000)

    private func incident(_ id: String, critical: Bool = false, state: WatchIncidentState = .triggered, mine: Bool = false, minutesAgo: Double = 0) -> WatchIncident {
        return WatchIncident(
            id: id,
            number: 100,
            title: "title " + id,
            critical: critical,
            state: state,
            ownedByMe: mine,
            escalated: false,
            queued: false,
            startedAt: base.addingTimeInterval(-minutesAgo * 60),
            escalateAt: base.addingTimeInterval(300)
        )
    }

    func testContextKeepsOpenOnesMostUrgentFirst() {
        let items: [WatchIncident] = [
            incident("taken", state: .acknowledged, minutesAgo: 1),
            incident("warn", minutesAgo: 2),
            incident("done", state: .resolved),
            incident("mine", state: .acknowledged, mine: true, minutesAgo: 3),
            incident("crit-old", critical: true, minutesAgo: 30),
            incident("crit-new", critical: true, minutesAgo: 5),
        ]
        let context: WatchContext = WatchLogic.context(incidents: items, updatedAt: base)
        XCTAssertTrue(context.signedIn)
        XCTAssertEqual(context.openCount, 5)
        XCTAssertEqual(context.incidents.map { (item: WatchIncident) -> String in item.id }, ["crit-new", "crit-old", "warn", "mine", "taken"])
    }

    func testContextIsCapped() {
        var items: [WatchIncident] = []
        for index in 0..<20 { items.append(incident("i" + String(index), minutesAgo: Double(index))) }
        let context: WatchContext = WatchLogic.context(incidents: items, updatedAt: base)
        XCTAssertEqual(context.incidents.count, WatchContext.maxIncidents)
        XCTAssertEqual(context.openCount, 20)
    }

    func testCardModes() {
        let context: WatchContext = WatchLogic.context(incidents: [
            incident("a", critical: true),
            incident("b", state: .acknowledged, mine: true),
            incident("c", state: .acknowledged),
        ], updatedAt: base)
        let cards: [WatchCard] = WatchLogic.cards(context, localAcks: [])
        XCTAssertEqual(cards.map { (card: WatchCard) -> WatchCardMode in card.mode }, [.alert, .owned, .taken])
    }

    func testNoCardsWhenSignedOutOrUnknown() {
        XCTAssertTrue(WatchLogic.cards(nil, localAcks: []).isEmpty)
        XCTAssertTrue(WatchLogic.cards(WatchContext.signedOut(at: base), localAcks: []).isEmpty)
    }

    func testLocalAckShowsTheIncidentAsMineUntilConfirmed() {
        let context: WatchContext = WatchLogic.context(incidents: [incident("a", critical: true), incident("b")], updatedAt: base)
        let cards: [WatchCard] = WatchLogic.cards(context, localAcks: ["a"])
        XCTAssertEqual(cards.first?.id, "b")
        let taken: WatchCard? = cards.first(where: { (card: WatchCard) -> Bool in card.id == "a" })
        XCTAssertEqual(taken?.mode, .owned)
        XCTAssertNil(taken?.incident.escalateAt)
    }

    func testPendingAcksAreDroppedOnceThePhoneConfirms() {
        let still: WatchContext = WatchLogic.context(incidents: [incident("a")], updatedAt: base)
        XCTAssertEqual(WatchLogic.pendingAcks(["a"], after: still), ["a"])
        let confirmed: WatchContext = WatchLogic.context(incidents: [incident("a", state: .acknowledged, mine: true)], updatedAt: base)
        XCTAssertEqual(WatchLogic.pendingAcks(["a"], after: confirmed), [])
        let gone: WatchContext = WatchLogic.context(incidents: [], updatedAt: base)
        XCTAssertEqual(WatchLogic.pendingAcks(["a"], after: gone), [])
    }

    func testNewCriticalOnlyForNewlyUntakenCritical() {
        let old: WatchContext = WatchLogic.context(incidents: [incident("a", critical: true)], updatedAt: base)
        let new: WatchContext = WatchLogic.context(incidents: [incident("a", critical: true), incident("b", critical: true), incident("w")], updatedAt: base)
        XCTAssertEqual(WatchLogic.newCritical(old: old, new: new), ["b"])
        XCTAssertEqual(WatchLogic.newCritical(old: new, new: new), [])
        XCTAssertEqual(WatchLogic.newCritical(old: nil, new: old), ["a"])
    }

    // MARK: payloads

    func testContextRoundTripsThroughAMessage() {
        let context: WatchContext = WatchLogic.context(incidents: [incident("a", critical: true)], updatedAt: base)
        let message: [String: Any] = WatchCodec.message(context, key: WatchCodec.contextKey)
        XCTAssertTrue(message[WatchCodec.contextKey] is Data)
        XCTAssertEqual(WatchCodec.decode(WatchContext.self, from: message, key: WatchCodec.contextKey), context)
    }

    func testCommandAndReplyRoundTrip() {
        let command: WatchCommand = WatchCommand(kind: .ack, incidentID: "a")
        XCTAssertEqual(WatchCodec.decode(WatchCommand.self, from: WatchCodec.message(command, key: WatchCodec.commandKey), key: WatchCodec.commandKey), command)
        let reply: WatchReply = WatchReply(outcome: .queued)
        XCTAssertEqual(WatchCodec.decode(WatchReply.self, from: WatchCodec.message(reply, key: WatchCodec.replyKey), key: WatchCodec.replyKey), reply)
    }

    func testMissingOrDamagedPayloadIsNil() {
        XCTAssertNil(WatchCodec.decode(WatchContext.self, from: [:], key: WatchCodec.contextKey))
        XCTAssertNil(WatchCodec.decode(WatchContext.self, from: [WatchCodec.contextKey: "text"], key: WatchCodec.contextKey))
        XCTAssertNil(WatchCodec.decode(WatchContext.self, from: [WatchCodec.contextKey: Data("{}".utf8)], key: WatchCodec.contextKey))
    }

    func testUnknownValuesFromANewerPhoneAreTolerated() {
        let json: String = """
        {"outcome":"something_new","extra":1}
        """
        let reply: WatchReply? = try? JSONDecoder().decode(WatchReply.self, from: Data(json.utf8))
        XCTAssertEqual(reply?.outcome, .failed)

        let incidentJSON: String = """
        {"id":"x","number":7,"title":"t","critical":true,"state":"paused","ownedByMe":false,"escalated":false,"queued":false,"startedAt":1800000000,"newField":"y"}
        """
        let decoder: JSONDecoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let decoded: WatchIncident? = try? decoder.decode(WatchIncident.self, from: Data(incidentJSON.utf8))
        XCTAssertEqual(decoded?.state, .triggered)
        XCTAssertNil(decoded?.escalateAt)
        XCTAssertNil(decoded?.escalationLevel, "an older phone does not send the T-232 fields")
        XCTAssertNil(decoded?.manual)
        XCTAssertNil(decoded?.hasPostmortem)

        let withLevel: String = """
        {"id":"x","number":7,"title":"t","critical":true,"state":"triggered","ownedByMe":false,"escalated":true,"queued":false,"startedAt":1800000000,"escalationLevel":2,"manual":true,"hasPostmortem":false}
        """
        let newer: WatchIncident? = try? decoder.decode(WatchIncident.self, from: Data(withLevel.utf8))
        XCTAssertEqual(newer?.escalationLevel, 2)
        XCTAssertEqual(newer?.manual, true)
        XCTAssertEqual(newer?.hasPostmortem, false)
    }
    // MARK: screens and account switch

    func testScreens() {
        XCTAssertEqual(WatchLogic.screen(nil, localAcks: []), .notSynced)
        XCTAssertEqual(WatchLogic.screen(WatchContext.signedOut(at: base), localAcks: []), .signedOut)
        XCTAssertEqual(WatchLogic.screen(WatchContext.awaiting(at: base), localAcks: []), .notSynced)
        XCTAssertEqual(WatchLogic.screen(WatchLogic.context(incidents: [], updatedAt: base), localAcks: []), .calm)
        let context: WatchContext = WatchLogic.context(incidents: [incident("a", critical: true)], updatedAt: base)
        XCTAssertEqual(WatchLogic.screen(context, localAcks: []), .cards(WatchLogic.cards(context, localAcks: [])))
    }

    func testAwaitingContextHidesThePreviousAccount() {
        let awaiting: WatchContext = WatchContext.awaiting(at: base)
        XCTAssertTrue(awaiting.signedIn)
        XCTAssertTrue(awaiting.incidents.isEmpty)
        XCTAssertTrue(WatchLogic.cards(awaiting, localAcks: []).isEmpty)
        // Local acks of the previous account are dropped.
        XCTAssertEqual(WatchLogic.pendingAcks(["a"], after: awaiting), [])
        let message: [String: Any] = WatchCodec.message(awaiting, key: WatchCodec.contextKey)
        XCTAssertEqual(WatchCodec.decode(WatchContext.self, from: message, key: WatchCodec.contextKey), awaiting)
    }

    func testContextWithoutTheAwaitingFieldStillDecodes() {
        let json: String = """
        {"signedIn":true,"incidents":[],"openCount":0,"updatedAt":1800000000}
        """
        let decoder: JSONDecoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        let decoded: WatchContext? = try? decoder.decode(WatchContext.self, from: Data(json.utf8))
        XCTAssertNotNil(decoded)
        XCTAssertNil(decoded?.awaitingFirstLoad)
    }

    func testAckIsRefusedUnlessTheIncidentIsAnUntakenOneOfThisAccount() {
        let current: [WatchIncident] = [
            incident("open", critical: true),
            incident("taken", state: .acknowledged),
            incident("done", state: .resolved),
        ]
        XCTAssertNil(WatchLogic.ackRefusal(incidentID: "open", current: current))
        XCTAssertEqual(WatchLogic.ackRefusal(incidentID: "taken", current: current), .failed)
        XCTAssertEqual(WatchLogic.ackRefusal(incidentID: "done", current: current), .failed)
        // An id from another account (or a list not loaded yet) is not acted on.
        XCTAssertEqual(WatchLogic.ackRefusal(incidentID: "other-account", current: current), .unavailable)
        XCTAssertEqual(WatchLogic.ackRefusal(incidentID: "open", current: []), .unavailable)
    }
}
