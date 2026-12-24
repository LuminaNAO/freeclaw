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
    readonly property string poll: `sh -c '
        profile=$OPENCLAW_PROFILE
        case "$profile" in ""|[Dd][Ee][Ff][Aa][Uu][Ll][Tt]) suffix=;; *) suffix=-$profile;; esac
        unit=$OPENCLAW_SYSTEMD_UNIT
        [ -n "$unit" ] || unit=openclaw-gateway$suffix
        unit=\${unit%.service}
        systemctl --user show -p ActiveState -p InvocationID -- "$unit.service" || exit 1
        file="$XDG_RUNTIME_DIR/$unit.talk.json"
        if [ -f "$file" ]; then exec cat "$file"; fi
    '`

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
            if (source === root.poll) {
                const lines = data.stdout.split("\n")
                root.online = lines.includes("ActiveState=active")
                let state = {}
                const json = lines.find(line => line.startsWith("{"))
                if (root.online && json) {
                    try {
                        const saved = JSON.parse(json)
                        if (saved.invocation && lines.includes("InvocationID=" + saved.invocation))
                            state = saved
                    } catch (error) { /* No readable Talk state. */ }
                }
                root.phase = state.phase || "idle"
                root.reason = state.error || ""
                return
            }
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
                root.reason = "Gateway unavailable"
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
