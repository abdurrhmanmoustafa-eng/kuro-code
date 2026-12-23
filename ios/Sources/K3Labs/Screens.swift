import SwiftUI
import UIKit

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        ZStack {
            Color.k3Bg.ignoresSafeArea()
            switch model.screen {
            case .pair: PairView()
            case .connecting: ConnectingView()
            case .offline: OfflineView()
            case .web: EmptyView()
            }
            if model.screen == .web, let p = model.pairing, let h = model.host {
                WebShell(pairing: p, host: h, selfcheck: model.selfcheck)
                    .id(model.reloadToken)
                    .ignoresSafeArea()
            }
        }
        .foregroundStyle(Color.k3Text)
        .onAppear { model.start() }
        .fullScreenCover(isPresented: $model.scanning) {
            ScannerSheet(onCode: { model.pair(text: $0) }, onClose: { model.scanning = false })
        }
    }
}

struct PairView: View {
    @Environment(AppModel.self) private var model
    @State private var pasting = false
    @State private var linkText = ""

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 30)
            Logo(size: 88)
            Text("Kuro Code")
                .font(.system(size: 32, weight: .bold))
                .padding(.top, 22)
            Text("Your coding agent, in your pocket. It runs on your PC; this app connects to it.")
                .font(.system(size: 16))
                .foregroundStyle(Color.k3Muted)
                .multilineTextAlignment(.center)
                .padding(.top, 8)
                .padding(.horizontal, 36)

            VStack(alignment: .leading, spacing: 14) {
                step(1, "On your PC, open Kuro Code › Settings › Phone.")
                step(2, "Turn on **Let my phone connect**, then click **Pair a phone**.")
                step(3, "Scan the QR code it shows.")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(18)
            .background(Color.k3Surface, in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Color.k3Line))
            .padding(.horizontal, 24)
            .padding(.top, 30)

            if let m = model.message {
                Text(m)
                    .font(.system(size: 14))
                    .foregroundStyle(Color.k3Warn)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
                    .padding(.top, 18)
            }
            Spacer(minLength: 20)
            if model.busy {
                HStack(spacing: 10) {
                    ProgressView().tint(.white)
                    Text(model.status ?? "Connecting…")
                        .font(.system(size: 14))
                        .foregroundStyle(Color.k3Muted)
                }
                .padding(.horizontal, 28)
                .padding(.bottom, 18)
            }
            Button {
                model.message = nil
                model.scanning = true
            } label: {
                Label("Scan the QR code", systemImage: "qrcode.viewfinder")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 54)
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 14))
                    .foregroundStyle(.black)
            }
            .disabled(model.busy)
            .padding(.horizontal, 24)
            Button("Paste a pairing link") {
                let clip = UIPasteboard.general.string ?? ""
                linkText = clip.hasPrefix("k3labs://") ? clip : ""
                pasting = true
            }
            .font(.system(size: 16))
            .foregroundStyle(Color.k3Text)
            .disabled(model.busy)
            .padding(.top, 16)
            .padding(.bottom, 18)
        }
        .alert("Paste the pairing link", isPresented: $pasting) {
            TextField("k3labs://pair?…", text: $linkText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Connect") { model.pair(text: linkText) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("On your PC: Settings › Phone › Pair a phone › Copy pairing link. Send it to your phone, then paste it here.")
        }
    }

    private func step(_ n: Int, _ text: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(n)")
                .font(.system(size: 13, weight: .semibold))
                .frame(width: 24, height: 24)
                .background(Color.k3Line, in: Circle())
            Text(text)
                .font(.system(size: 15))
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct ConnectingView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 22) {
            Logo(size: 72)
            HStack(spacing: 10) {
                ProgressView().tint(.white)
                Text("Connecting to \(model.pairing?.pcName ?? "your PC")…")
                    .foregroundStyle(Color.k3Muted)
            }
        }
    }
}

struct OfflineView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            Logo(size: 72)
            Text("Can't reach \(model.pairing?.pcName ?? "your PC")")
                .font(.system(size: 22, weight: .semibold))
                .multilineTextAlignment(.center)
                .padding(.top, 22)
            Text("Kuro Code needs to be open on the PC with phone access on, and this phone on the same Wi‑Fi (or both on Tailscale). Still trying…")
                .font(.system(size: 15))
                .foregroundStyle(Color.k3Muted)
                .multilineTextAlignment(.center)
                .padding(.top, 10)
                .padding(.horizontal, 34)
            ProgressView().tint(.white).padding(.top, 22)
            Spacer()
            Button {
                model.connect()
            } label: {
                Text("Try again")
                    .font(.system(size: 17, weight: .semibold))
                    .frame(maxWidth: .infinity)
                    .frame(height: 54)
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 14))
                    .foregroundStyle(.black)
            }
            .padding(.horizontal, 24)
            Button("Pair with a different PC") { model.unpair() }
                .font(.system(size: 16))
                .foregroundStyle(Color.k3Text)
                .padding(.top, 16)
                .padding(.bottom, 18)
        }
    }
}
