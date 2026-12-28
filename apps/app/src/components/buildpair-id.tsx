import { useEffect, useState } from "react";
import { Platform, Share, View } from "react-native";
import { ApiError, getBuildpairId } from "../lib/api";
import { useColors } from "../lib/theme";
import { Text } from "./text";
import { Button, ErrorText } from "./ui";

/** Your own Buildpair ID, on your own profile only, to hand to someone who wants to invite you. */
export function BuildpairId() {
  const colors = useColors();
  const [id, setId] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    getBuildpairId()
      .then((r) => setId(r.buildpairId ?? ""))
      .catch((e: Error) => {
        // An older server has no IDs, so there is nothing to show or to try again.
        if (!(e instanceof ApiError && e.status === 404))
          setError(`Couldn't load your Buildpair ID. ${e.message} Open this page again to retry.`);
      });
  }, []);
  const copy = async () => {
    setError("");
    if (Platform.OS !== "web") return void (await Share.share({ message: id }));
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
    } catch {
      setError("Couldn't copy. Select your ID and copy it yourself.");
    }
  };
  if (!id) return <ErrorText>{error}</ErrorText>;
  return (
    <View style={{ gap: 2 }}>
      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.sub }}>Buildpair ID</Text>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
        <Text selectable style={{ flex: 1, minWidth: 170, fontSize: 15, color: colors.ink }}>
          {id}
        </Text>
        <Button
          label={Platform.OS !== "web" ? "Share" : copied ? "Copied" : "Copy"}
          kind="secondary"
          onBlock
          accessibilityLabel={
            Platform.OS !== "web"
              ? "Share your Buildpair ID"
              : copied
                ? "Copied your Buildpair ID"
                : "Copy your Buildpair ID"
          }
          onPress={copy}
        />
      </View>
      <Text style={{ fontSize: 12, color: colors.faint }}>
        Someone who has it can invite you to a space. You choose whether to join.
      </Text>
      <ErrorText>{error}</ErrorText>
    </View>
  );
}
