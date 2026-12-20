cask "codexdock" do
  version "0.12.3"
  sha256 "4aeea0cd1eec7bd1b0984eb0add5bfd991ced75337bfddde74638a47308a31e6"

  url "https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"
  name "CodexDock"
  desc "Desktop manager for Codex accounts, sessions and local API services"
  homepage "https://github.com/siaosqqw/CodexDock"

  auto_updates true
  depends_on macos: :monterey

  app "CodexDock.app"
end
