pragma ComponentBehavior: Bound

import QtQuick
import QtQuick.Layouts
import org.kde.plasma.plasmoid
import org.kde.plasma.components as PC
import org.kde.plasma.plasma5support as Support
import org.kde.kirigami as Kirigami

PlasmoidItem {
    id: root
    preferredRepresentation: fullRepresentation
    property bool online: false
    property string phase: "idle"
    property string reason: ""
    property string action: ""
    readonly property string poll: "openclaw gateway talk state --json"

    function send(command) {
        action = "openclaw gateway " + command + " --json"
        cli.connectSource(action)
    }

    Support.DataSource {
        id: cli
        engine: "executable"
        connectedSources: []
        onNewData: (source, data) => {
            disconnectSource(source)
            if (source === root.poll && root.action !== "") return
            root.action = ""
            if (source.indexOf("gateway talk ") < 0) {
                connectSource(root.poll)
                return
            }
            try {
                const result = JSON.parse(data.stdout.trim())
                root.online = true
                root.phase = result.phase
                root.reason = result.error || ""
            } catch (error) {
                root.online = false
                root.phase = "idle"
                root.reason = source === root.poll ? "" : "Gateway unavailable"
            }
        }
    }
    Component.onCompleted: cli.connectSource(root.poll)
    Timer {
        interval: 3000
        repeat: true
        running: root.action === ""
        triggeredOnStart: false
        onTriggered: cli.connectSource(root.poll)
    }
    fullRepresentation: RowLayout {
        spacing: Kirigami.Units.smallSpacing
        Layout.minimumWidth: implicitWidth
        Layout.minimumHeight: implicitHeight
        PC.Button {
            text: "Start"
            enabled: !root.online && !root.action
            onClicked: root.send("start")
        }
        PC.Button {
            text: "Stop"
            enabled: root.online && !root.action
            onClicked: root.send("stop")
        }
        PC.Button {
            text: root.phase === "starting" || root.action.includes("talk start") ? "Starting…"
                : root.phase === "stopping" ? "Ending…" : root.reason || "Talk"
            enabled: root.online && !root.action && root.phase !== "stopping"
            checked: root.phase === "live"
            onClicked: root.send(root.phase === "idle" ? "talk start" : "talk stop")
        }
    }
}
