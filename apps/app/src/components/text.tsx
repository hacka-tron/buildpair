import {
  Text as NativeText,
  TextInput as NativeTextInput,
  StyleSheet,
  type TextInputProps,
  type TextProps,
  type TextStyle,
} from "react-native";
import { withTypeface } from "../lib/fonts";

/**
 * The app's `Text` and `TextInput`: React Native's, with the typeface applied (see lib/fonts.ts). Every file
 * imports these in place of react-native's, so `fontWeight` keeps working on the web and on phones.
 */
export function Text({ style, ...rest }: TextProps) {
  return <NativeText style={withTypeface(StyleSheet.flatten(style) ?? {})} {...rest} />;
}

export function TextInput({ style, ...rest }: TextInputProps) {
  return <NativeTextInput style={withTypeface((StyleSheet.flatten(style) ?? {}) as TextStyle)} {...rest} />;
}
